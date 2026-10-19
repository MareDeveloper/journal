import { Component, OnInit, OnDestroy, HostListener, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule, ActivatedRoute } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { TradeService } from '../../../core/services/trade.service';
import { AgentService } from '../../../core/services/agent.service';
import { Navbar } from '../../navbar/navbar';
import { Trade } from '../../../core/models/trade.model';
import { TradeChatMessage, ChatRuleSuggestion, ChatRuleScope } from '../../../core/models/trade.model';
import { TitleizePipe } from '../../../core/pipes/titleize.pipe';
import { BehaviorSubject, Subject, of } from 'rxjs';
import { switchMap, catchError, tap, takeUntil } from 'rxjs/operators';
import { environment } from '../../../../environments/environment';

/**
 * Does this message read like "don't do this again"?
 *
 * Client-side HINT only: it labels the send button and clears on send. The backend's
 * `detectRuleIntent()` is authoritative — it parses the same wording (latin + cyrillic)
 * and decides whether the "Activate rule" card is offered, so a mismatch here can never
 * create or hide a rule on its own.
 */
function looksLikeRuleInstruction(text: string): boolean {
  const t = (text || '').trim();
  if (t.length < 4 || t.endsWith('?')) return false;
  if (/^\s*(why|what|how|when|where|who|which|should|would|could|can|is|are|was|did|do|does|za[sš]to|šta|sta|kako|kad|kada|gde|gdje|da li|je li|jel|treba li)\b/i.test(t)) {
    return false;
  }
  return (
    /\b(never|not|don'?t|do not|stop)\b[^.?!]{0,40}\b(tak(e|ing)|trad(e|ing)|enter(ing)?|open(ing)?|repeat(ing)?)\b/i.test(t) ||
    /\b(never|not|don'?t|do not|stop)\b[^.?!]{0,25}\bagain\b/i.test(t) ||
    /\b(block|ban|forbid|prevent)\b/i.test(t) ||
    /\bne(?:moj|mojmo)?\b[^.?!]{0,40}\b(tr|ulaz|otvar|ponavl|uzim)/i.test(t) ||
    /\bvi[šs]e\b[^.?!]{0,40}\bne\b/i.test(t) ||
    /\b(zabrani|blokiraj|preveniraj)\b/i.test(t) ||
    /(?:^|\s)не(?:мој|мојмо)?[\s\S]{0,40}(?:рад|трејд|улаз|отвар|понавл)/i.test(t) ||
    /(?:^|\s)више[\s\S]{0,40}не(?:\s|$)/i.test(t)
  );
}

/**
 * Convert a (possibly) HTML-formatted string into clean PLAIN TEXT.
 *
 * The "Lessons learned", "Mistakes" and "AI Review" values are shown in plain
 * <textarea> / interpolation (not rendered as HTML), so any tags would appear
 * literally (e.g. "<p>...</p><ul><li>...</li></ul>"). Older AI-generated reviews
 * were stored with HTML, so we normalise on display as well as at the source.
 * Mirrors `stripHtmlToText()` in journal-backend/src/services/ai-review.ts.
 */
function stripHtmlToText(input: string | null | undefined): string {
  if (!input) return '';
  let text = String(input);
  text = text.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  text = text.replace(/<\s*(p|div|ul|ol|h[1-6])\b[^>]*>/gi, '\n');
  text = text.replace(/<\s*\/\s*(p|div|ul|ol|h[1-6])\s*>/gi, '\n');
  text = text.replace(/<\s*li[^>]*>/gi, '- ');
  text = text.replace(/<\s*\/\s*li\s*>/gi, '\n');
  text = text.replace(/<\/?[^>]+>/g, '');
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

@Component({
  selector: 'app-trade-detail',
  standalone: true,
  imports: [CommonModule, RouterModule, Navbar, FormsModule, TitleizePipe],
  templateUrl: './trade-detail.html',
  styleUrl: './trade-detail.scss',
})
export class TradeDetail implements OnInit, OnDestroy {
  private tradeSubject = new BehaviorSubject<any | null>(null);
  trade$ = this.tradeSubject.asObservable();
  private destroy$ = new Subject<void>();
  
  trade: Trade | null = null;
  tradeId: string | null = null;
  idTrade: string | null = null;
  documentId: string | null = null;
  currency: string = '';
  instrument_name: string = '';
  screenshots: any[] = [];
  currentSlideIndex: number = 0;
  profit: number | null = null;
  pnl: string = '';
  selectedFile: File | null = null;
  selectedFiles: FileList | null = null;
  uploading: boolean = false;
  loading: boolean = true;
  loadedOnce: boolean = false;
  tags: string[] = [];
  allTags: any[] = [];
  selectedTagIds: number[] = [];
  tagsDropdownOpen: boolean = false;
  newTagName: string = '';
  creatingTag: boolean = false;
  lessonsLearned: string = '';
  mistakes: string = '';
  aiReviewResult: string | null = null;
  analyzing: boolean = false;

  // ── Per-trade AI chat ──────────────────────────────────────────────────
  // The thread renders UNDER the review text inside the AI Review section, so the
  // conversation always sits next to the analysis it is about.
  chatMessages: TradeChatMessage[] = [];
  chatInput: string = '';
  chatSending: boolean = false;
  chatError: string = '';
  /** Who approved this trade + which AI wrote the review (provenance line). */
  reviewContext: { approvedBy?: string; reviewedBy?: string; model?: string } | null = null;
  approvingThesis: { approvedBy?: string; confidence?: number | null; reasoning?: string | null } | null = null;
  loadingChat: boolean = false;
  /**
   * WHO opened this trade — the bot (an engine) or the trader by hand.
   * Read from the trade's own `setup_snapshot` (source + approvalPath), so it shows
   * immediately without waiting for the chat thread.
   */
  provenance: 'engine' | 'manual' | null = null;
  provenanceLabel: string | null = null;
  /**
   * The rule the AI's last reply was about ("don't do this again") — rendered as an
   * "Activate rule" card under the thread. Nothing is saved until the user clicks.
   */
  chatRule: ChatRuleSuggestion | null = null;
  /** Scopes already covered by an active rule ("setup" | "pair_direction" | "pair"). */
  chatRuleExistingScopes: ChatRuleScope[] = [];
  /** The suggested rule was activated from this page. */
  chatRuleActivated: boolean = false;
  chatRuleSaving: boolean = false;
  chatRuleError: string = '';
  /** A different (narrower/wider) scope was chosen for the offered rule. */
  chatRuleOverrideScope: ChatRuleScope | null = null;

  // ── Trade Rules ("don't approve this setup again") ─────────────────────
  ruleSaving: boolean = false;
  ruleMessage: string = '';
  ruleMessageIsError: boolean = false;
  /** Scope used by the row of rule buttons under the review (context / pair). */
  ruleScope: ChatRuleScope = 'setup';
  /** This trade already has an active rule (so the buttons read as "already active"). */
  ruleExists: boolean = false;

  preTradeEmotions = [
    "FOMO", "Fear of Loss (Hesitation)", "Calm", "Anxious", 
    "Excited", "Greed", "Impatience", "Overconfidence", "Boredom", "Desperation"
  ];

  postTradeEmotions = [
    "Regret", "Anger", "Frustration", "Fear", "Revenge", 
    "Denial", "Shame", "Guilt", "Despair", "Hopelessness"
  ];

  tradeData: any;
  bcdUri = environment.strapiUrl;

  constructor(
    private route: ActivatedRoute,
    public tradeService: TradeService,
    private agentService: AgentService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    // Koristimo switchMap da automatski cancel-ujemo prethodni zahtev
    // i NE emitujemo null pre vremena (sto izaziva *ngIf da ukloni DOM
    // pre nego sto podaci stignu)
    this.route.paramMap.pipe(
      takeUntil(this.destroy$),
      switchMap(params => {
        const id = params.get('id');
        if (id) {
          this.loading = true;
          this.tradeId = id;
          this.idTrade = id;
          return this.tradeService.getTradeById(id).pipe(
            tap(trade => {
              this.processTradeData(trade);
            }),
            catchError(err => {
              console.error('Error loading trade by ID:', id, err);
              this.clearTradeData();
              return of(null);
            })
          );
        } else {
          console.error('Trade ID not found in route parameters.');
          this.clearTradeData();
          return of(null);
        }
      })
    ).subscribe();
  }

  ngOnDestroy() {
    this.destroy$.next();
    this.destroy$.complete();
  }

  private clearTradeData() {
    this.tradeData = null;
    this.trade = null;
    this.tradeSubject.next(null);
    this.loadedOnce = true;
    this.loading = false;
    this.cdr.detectChanges();
  }

  private processTradeData(trade: Trade) {
    let data: any = trade;
    
    // Ako getTradeById vrati { data: {...} } umesto direktnog objekta (zastita)
    if (data && (data as any).data) {
      const inner = (data as any).data;
      if (Array.isArray(inner)) {
        data = inner[0];
      } else if (inner && inner.id) {
        data = inner;
      }
    }
    
    // Strapi 4 legacy: { id, attributes ... } }
    if (data && data.id && (data as any).attributes) {
      data = { id: data.id, documentId: data.documentId, ...(data as any).attributes };
    }
    
    if (data && data.id) {
      this.tradeData = { ...data };
      this.trade = { ...data };
      
      this.documentId = data.documentId || String(data.id);
      this.tradeId = String(data.id);
      
      // Učitavamo tagove povezane sa trade-om
      const tagArray = this.extractArray(data, 'tags');
      this.tags = tagArray.map((t: any) => t.name || '').filter(Boolean);
      this.selectedTagIds = tagArray.map((t: any) => t.id).filter(Boolean);

      // Učitavamo sve dostupne tagove korisnika
      this.loadAllTags();

      this.lessonsLearned = stripHtmlToText(this.tradeService.getTradeData(data, 'lessons_learned')) || '';
      this.mistakes = stripHtmlToText(this.tradeService.getTradeData(data, 'mistakes')) || '';
      const aiReviewRaw = this.tradeService.getTradeData(data, 'ai_review') || null;
      this.aiReviewResult = aiReviewRaw ? stripHtmlToText(aiReviewRaw) : null;
      this.currency = this.tradeService.getTradeData(data, 'currency') || 'CNA';
      this.profit = this.tradeService.getTradeData(data, 'profit_loss') ?? null;

      // Provenance + existing conversation (best-effort: an older trade simply has none).
      const ctx = this.tradeService.getTradeData(data, 'review_context');
      this.reviewContext = ctx && typeof ctx === 'object' ? ctx : null;

      this.loadChatThread();
      
      this.screenshots = this.extractScreenshots(data);
      this.currentSlideIndex = 0;
      
      this.instrument_name = this.tradeService.getTradeData(data, 'instrument_name') || null;
      
      // EMITUJEMO tradeSubject TEK KADA su SVI property-i postavljeni
      this.tradeSubject.next({ ...this.tradeData });
      this.loadedOnce = true;
      this.loading = false;
      
      // Rucno pokrecemo change detection posto se ovo desava u RxJS tap/switchMap
      this.cdr.detectChanges();
    } else {
      this.clearTradeData();
    }
  }

  loadCurrentTrade() {
    if (this.tradeId) {
      this.loadTradeDetailsById(this.tradeId);
    }
  }

  /** Bezbedno izvlaci niz iz relacije koja moze biti { data: [...] } ili direktan niz */
  private extractArray(data: any, field: string): any[] {
    const value = this.tradeService.getTradeData(data, field);
    if (!value) return [];
    
    // Strapi 5 populate=* vraca ili direktan niz objekata ili { data: [...] }
    if (value.data && Array.isArray(value.data)) return value.data;
    if (Array.isArray(value)) return value;
    if (typeof value === 'object' && value.id) return [value];
    
    return [];
  }

  private extractScreenshots(data: any): any[] {
    const value = this.tradeService.getTradeData(data, 'screenshots');
    if (!value) return [];

    if (Array.isArray(value)) {
      return value;
    }
    
    // Format 2: { data: [{ id, url, ... }, ...] }
    if (value.data && Array.isArray(value.data)) {
      return value.data;
    }
    
    // Format 3: Pojedinacni objekat (samo jedan screenshot)
    if (typeof value === 'object' && value.id) {
      return [value];
    }
    
    return [];
  }

  // Ostavljena za kompatibilnost (npr. ako se poziva iz template-a)
  // Glavna logika je sada u processTradeData
  loadTradeDetailsById(id: string) {
    this.loading = true;
    this.uploading = false;
    this.tradeService.getTradeById(id).subscribe({
      next: (trade: Trade) => {
        this.processTradeData(trade);
      },
            error: (err) => {
        console.error('Error loading trade by ID:', id, err);
        this.clearTradeData();
      }
    });
  }
  
  getScreenshotUrl(index: number): string {
    const screenshot = this.screenshots[index];
    if (!screenshot) return '';
    
    // Strapi 5 upload plugin vraca objekat ciji url moze biti na razlicitim nivoima
    let url = screenshot.url;
    
    // Ako nema url, proveri da li je screenshot umotan u attributes (Strapi 4 legacy)
    if (!url && screenshot.attributes) {
      url = screenshot.attributes.url || screenshot.attributes.formats?.small?.url || screenshot.attributes.formats?.thumbnail?.url;
    }
    
    // Fallback na formate
    if (!url) {
      url = screenshot.formats?.small?.url || screenshot.formats?.thumbnail?.url;
    }
    
    if (!url) return '';
    
    const fullUrl = url.startsWith('http') ? url : `${environment.strapiUrl}${url}`;
    return fullUrl;
  }

  getCurrentScreenshotUrl(): string {
    return this.getScreenshotUrl(this.currentSlideIndex);
  }

  hasScreenshots(): boolean {
    return this.screenshots.length > 0;
  }

  get totalSlides(): number {
    return this.screenshots.length;
  }

  prevSlide() {
    if (this.currentSlideIndex > 0) {
      this.currentSlideIndex--;
    }
  }

  nextSlide() {
    if (this.currentSlideIndex < this.screenshots.length - 1) {
      this.currentSlideIndex++;
    }
  }

  goToSlide(index: number) {
    if (index >= 0 && index < this.screenshots.length) {
      this.currentSlideIndex = index;
    }
  }

  removeScreenshot(index?: number) {
    const docId = this.documentId;
    if (!docId) {
      console.error('Document ID is missing, cannot remove screenshot.');
      return;
    }

    const removeIndex = index ?? this.currentSlideIndex;
    const screenshotToRemove = this.screenshots[removeIndex];
    if (!screenshotToRemove) return;

    if (!confirm('Are you sure you want to remove this screenshot?')) {
      return;
    }

    this.uploading = true;

    // Ako imamo samo jednu sliku, postavi screenshots na null (obrisi sve)
    if (this.screenshots.length === 1) {
      this.tradeService.updateTrade(docId, { data: { screenshots: null } }).subscribe({
        next: (response) => {
          this.syncIdsFromResponse(response);
          this.screenshots = [];
          this.currentSlideIndex = 0;
          this.tradeData = { ...this.tradeData, screenshots: [] };
          this.tradeSubject.next({ ...this.tradeData });
          this.uploading = false;
        },
        error: (err) => {
          console.error('Error removing screenshot:', err);
          this.uploading = false;
          alert('Failed to remove screenshot.');
        }
      });
    } else {
      // Ako imamo vise slika, moramo poslati listu preostalih ID-eva
      const remainingIds = this.screenshots
        .filter((_, i) => i !== removeIndex)
        .map(s => s.id)
        .filter(Boolean);

      this.tradeService.updateTrade(docId, { data: { screenshots: remainingIds } }).subscribe({
        next: (response) => {
          this.syncIdsFromResponse(response);
          this.screenshots = this.screenshots.filter((_, i) => i !== removeIndex);
          if (this.currentSlideIndex >= this.screenshots.length) {
            this.currentSlideIndex = this.screenshots.length - 1;
          }
          if (this.currentSlideIndex < 0) this.currentSlideIndex = 0;
          
          this.tradeData = { ...this.tradeData, screenshots: [...this.screenshots] };
          this.tradeSubject.next({ ...this.tradeData });
          this.uploading = false;
        },
        error: (err) => {
          console.error('Error removing screenshot:', err);
          this.uploading = false;
          alert('Failed to remove screenshot.');
        }
      });
    }
  }

  onFileSelected(event: any) {
    const files: FileList = event.target.files;
    if (files && files.length > 0) {
      // Provera veličine svakog fajla - max 2 MB
      const maxSize = 2 * 1024 * 1024; // 2 MB u bajtovima
      for (let i = 0; i < files.length; i++) {
        if (files[i].size > maxSize) {
          alert(`File "${files[i].name}" exceeds the 2 MB size limit. Please select a smaller file.`);
          this.selectedFiles = null;
          event.target.value = ''; // resetuje input
          return;
        }
      }
      this.selectedFiles = files;
      this.uploadMultipleScreenshots();
    }
  }

  uploadMultipleScreenshots() {
    const numericId = this.tradeData?.id;
    if (!this.selectedFiles || !numericId) {
      console.error('Missing files or numeric trade ID for upload. numericId:', numericId);
      return;
    }

    this.uploading = true;
    let completed = 0;
    const total = this.selectedFiles.length;

    for (let i = 0; i < total; i++) {
      const file = this.selectedFiles[i];
      
      this.tradeService.uploadScreenshot(String(numericId), file).subscribe({
        next: (response) => {
          if (response && response[0]) {
            this.screenshots = [...this.screenshots, response[0]];
            this.tradeData = {
              ...this.tradeData,
              screenshots: [...this.screenshots]
            };
            this.tradeSubject.next({ ...this.tradeData });
          }
          completed++;
          if (completed >= total) {
            this.selectedFiles = null;
            this.uploading = false;
          }
        },
        error: (err) => {
          console.error('Greška pri uploadu slike:', err);
          completed++;
          if (completed >= total) {
            this.selectedFiles = null;
            this.uploading = false;
          }
        }
    });
    }
  }

  onEmotionChange(field: string, eventOrValue: any) {
    const newValue = typeof eventOrValue === 'string' ? eventOrValue : eventOrValue?.target?.value;
    if (!newValue || newValue === '') return;
    
    const docId = this.documentId;
    if (!docId) return;

    this.tradeService.updateTrade(docId, { data: { [field]: newValue } }).subscribe({
      next: (response) => {
        this.syncIdsFromResponse(response);
        this.tradeData = { ...this.tradeData, [field]: newValue };
        this.tradeSubject.next({ ...this.tradeData });
        this.cdr.detectChanges();
      },
      error: (err) => console.error('Greška pri čuvanju emocije:', err)
    });
  }

  // ============================================================
  // TRADE RULES
  // ============================================================

  /**
   * Create a "never take this setup again" rule from THIS trade, with the scope
   * chosen in the row of buttons (context / whole pair).
   *
   * Works for EVERY trade: when the engine recorded a setup signature the rule is
   * exact; a hand-opened trade falls back to its own context (pair + direction +
   * entry-candle pattern + trend). Previously this was hidden unless a signature
   * existed, which is why no rule could ever be created from real trades.
   */
  createRuleFromThisTrade(scope: ChatRuleScope = this.ruleScope) {
    const id = this.documentId || this.tradeId;
    if (!id || this.ruleSaving) return;

    this.ruleSaving = true;
    this.ruleMessage = '';
    this.ruleMessageIsError = false;

    this.tradeService.createTradeRule(id, scope, 'block').subscribe({
      next: (res) => {
        this.ruleSaving = false;
        this.ruleMessageIsError = false;
        this.ruleExists = true;
        this.ruleScope = scope;
        this.ruleMessage =
          `Rule active: "${res?.data?.title || 'rule'}". ` +
          `Future matching entries will be blocked. Manage it on the Discipline page.`;
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.ruleSaving = false;
        this.ruleMessageIsError = true;
        const msg =
          err?.error?.error?.message || err?.error?.message || err?.message || '';
        this.ruleMessage = msg || 'Could not create the rule. Please try again.';
        this.cdr.detectChanges();
      },
    });
  }

  /** The pair this trade was on (label for the "never trade X" button). */
  get tradePairLabel(): string {
    const snap = this.tradeService.getTradeData(this.tradeData, 'setup_snapshot');
    return snap?.pair || this.instrument_name || 'this pair';
  }

  /** Direction of the trade (label for the "never BUY X" button). */
  get tradeDirectionLabel(): string {
    const snap = this.tradeService.getTradeData(this.tradeData, 'setup_snapshot');
    const dir = String(snap?.direction || this.tradeService.getTradeData(this.tradeData, 'direction') || '').toUpperCase();
    return dir || '';
  }

  /**
   * True when this trade recorded enough context for a rule. Any trade with a pair
   * qualifies (at minimum a "never trade this pair" rule); engine trades additionally
   * support the exact-setup rule.
   */
  get canCreateSetupRule(): boolean {
    const snap = this.tradeService.getTradeData(this.tradeData, 'setup_snapshot');
    return !!(snap && typeof snap === 'object' && (snap.pair || snap.signature));
  }


  // ============================================================
  // PER-TRADE AI CHAT
  // ============================================================

  /** Load the stored conversation + provenance for this trade. */
  private loadChatThread() {
    const id = this.documentId || this.tradeId;
    if (!id) return;

    // The trade row itself already answers "who opened this?" — derive it first so the
    // badge is correct even if the chat endpoint is unavailable.
    this.applyProvenanceFromSnapshot(
      this.tradeService.getTradeData(this.tradeData, 'setup_snapshot')
    );

    this.loadingChat = true;
    this.tradeService.getTradeChat(id).subscribe({
      next: (res) => {
        const data = res?.data || {};
        this.chatMessages = Array.isArray(data.messages) ? data.messages : [];
        this.approvingThesis = data.approvingThesis || null;
        if (data.reviewContext) this.reviewContext = data.reviewContext;
        if (data.provenanceLabel) {
          this.provenance = data.provenance ?? null;
          this.provenanceLabel = data.provenanceLabel;
        }
        this.loadingChat = false;
        this.cdr.detectChanges();
        this.scrollChatToBottom();
      },
      error: () => {
        // A missing thread is normal for older trades — not an error worth showing.
        this.loadingChat = false;
        this.cdr.detectChanges();
      },
    });
  }

  /**
   * Why the SYSTEM closed this trade (time-stop or scalping 1R exit), if it did.
   *
   * Read from `close_reason`, which the trade sync fills from the Trade Manager BEFORE
   * untracking. The broker reports `USER` for any close we sent ourselves, so without
   * this the UI could not tell a time-stop from a manual close.
   */
  get autoExitKind(): 'time_stop' | 'first_target_full' | null {
    const reason = String(this.tradeService.getTradeData(this.tradeData, 'close_reason') || '').toLowerCase();
    if (!reason) return null;
    if (reason.startsWith('time stop')) return 'time_stop';
    if (reason.startsWith('first target reached')) return 'first_target_full';
    return null;
  }

  /** Display label for the system-close badge (null when the trade was not auto-closed). */
  get autoExitLabel(): string | null {
    const kind = this.autoExitKind;
    if (!kind) return null;
    const raw = String(this.tradeService.getTradeData(this.tradeData, 'close_reason') || '');
    // Keep the stored text as-is (it is already written for humans).
    return raw;
  }

  /**
   * Derive the "Opened by" badge from the trade's snapshot.
   *
   * Mirrors the backend's `summarizeProvenance()`: an engine `source` means the bot
   * opened it (whichever engine), `approvalPath: 'manual'` means the trader did, and an
   * unset origin is reported as unknown rather than assumed manual.
   *
   * Legacy rows (all `source: 'manual'`, no `approvalPath`) carry NO provenance — they
   * are left unlabelled instead of being retroactively declared manual or automated.
   */
  private applyProvenanceFromSnapshot(snapshot: any) {
    if (!snapshot || typeof snapshot !== 'object') {
      this.provenance = null;
      this.provenanceLabel = null;
      return;
    }
    const source = typeof snapshot.source === 'string' ? snapshot.source : null;
    if (snapshot.approvalPath === 'unknown') {
      this.provenance = null;
      this.provenanceLabel = 'Unknown origin (could not be established)';
      return;
    }
    if (source && source !== 'manual') {
      const engine =
        source === 'price-engine' ? 'Price Engine'
          : source === 'auto-trader' ? 'Auto-Trader'
            : source === 'ai-monitor' ? 'AI Monitor'
              : source;
      this.provenance = 'engine';
      this.provenanceLabel = `${engine} — automated`;
      return;
    }
    if (snapshot.approvalPath === 'manual') {
      this.provenance = 'manual';
      this.provenanceLabel = 'Manual (opened by the trader)';
      return;
    }
    // No recorded origin (legacy trade) — say nothing rather than guess.
    this.provenance = null;
    this.provenanceLabel = null;
  }

  /** Send the typed message and append the reply. */
  sendChatMessage() {
    const message = this.chatInput.trim();
    if (!message || this.chatSending) return;

    const id = this.documentId || this.tradeId;
    if (!id) {
      this.chatError = 'Cannot send: this trade has no id yet.';
      return;
    }

    this.chatError = '';
    this.chatSending = true;
    this.chatInput = '';
    // A new turn replaces the previous offer.
    this.chatRule = null;
    this.chatRuleExistingScopes = [];
    this.chatRuleActivated = false;
    this.chatRuleError = '';
    this.chatRuleOverrideScope = null;

    // Optimistically show the user's message so the send feels instant.
    this.chatMessages = [
      ...this.chatMessages,
      { role: 'user' as const, content: message, at: new Date().toISOString() },
    ];
    this.cdr.detectChanges();
    this.scrollChatToBottom();

    this.tradeService.sendTradeChatMessage(id, message).subscribe({
      next: (res) => {
        const data = res?.data || {};
        // Prefer the server's canonical thread (it enforces the storage cap).
        this.chatMessages = Array.isArray(data.messages) ? data.messages : this.chatMessages;
        this.chatSending = false;
        if (data.error) this.chatError = data.error;

        // The AI (or the intent detector) turned this turn into a "don't do this
        // again" instruction → offer the one-click "Activate rule" card.
        this.chatRule = data.suggestedRule || null;
        this.chatRuleExistingScopes = Array.isArray(data.ruleExistingScopes) ? data.ruleExistingScopes : [];
        if (this.chatRuleExistingScopes.length > 0) this.ruleExists = true;

        this.persistChatLocally();
        this.cdr.detectChanges();
        this.scrollChatToBottom();
      },
      error: (err) => {
        this.chatSending = false;
        this.chatError =
          err?.error?.error?.message ||
          err?.error?.message ||
          'Could not reach the AI. Please try again.';
        this.cdr.detectChanges();
      },
    });
  }

  /** True while the typed message reads like "don't do this again" (send-button hint). */
  get chatLooksLikeRule(): boolean {
    return looksLikeRuleInstruction(this.chatInput);
  }

  // ── "Activate rule" (the card offered by the chat) ─────────────────────

  /** Scope the offered rule will use (the suggestion's own, unless the user changed it). */
  get chatRuleScope(): ChatRuleScope {
    return this.chatRuleOverrideScope || this.chatRule?.scope || 'setup';
  }

  /** True when an active rule already covers the CURRENTLY chosen scope. */
  get chatRuleScopeCovered(): boolean {
    return this.chatRuleExistingScopes.includes(this.chatRuleScope);
  }

  /** Save the offered rule for the selected scope — this is what the user's click does. */
  activateChatRule() {
    if (this.chatRuleSaving || this.chatRuleActivated) return;
    if (this.chatRuleScopeCovered) return; // already enforced for this scope

    const id = this.documentId || this.tradeId;
    if (!id) {
      this.chatRuleError = 'Cannot save the rule: this trade has no id yet.';
      return;
    }

    this.chatRuleSaving = true;
    this.chatRuleError = '';

    const scope = this.chatRuleScope;
    this.tradeService
      .createTradeRule(id, scope, this.chatRule?.severity || 'block')
      .subscribe({
        next: (res) => {
          this.chatRuleSaving = false;
          this.chatRuleActivated = true;
          this.ruleExists = true;
          this.ruleScope = scope;
          if (!this.chatRuleExistingScopes.includes(scope)) this.chatRuleExistingScopes = [...this.chatRuleExistingScopes, scope];
          this.ruleMessage = `Rule active: "${res?.data?.title || this.chatRule?.title || 'rule'}". ` +
            `It now blocks matching future entries and is listed on the Discipline page.`;
          this.ruleMessageIsError = false;
          this.cdr.detectChanges();
        },
        error: (err) => {
          this.chatRuleSaving = false;
          this.chatRuleError =
            err?.error?.error?.message ||
            err?.error?.message ||
            'Could not activate the rule. Please try again.';
          this.cdr.detectChanges();
        },
      });
  }

  /** Change which dimension the offered rule covers (context → pair, etc.). */
  setChatRuleScope(scope: ChatRuleScope) {
    if (this.chatRuleSaving || this.chatRuleActivated) return;
    this.chatRuleOverrideScope = scope;
    this.cdr.detectChanges();
  }

  /** Hide the offer without saving anything. */
  dismissChatRule() {
    if (this.chatRuleSaving) return;
    this.chatRule = null;
    this.chatRuleError = '';
    this.cdr.detectChanges();
  }

  /** Enter sends; Shift+Enter inserts a newline. */
  onChatKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.sendChatMessage();
    }
  }

  private scrollChatToBottom() {
    setTimeout(() => {
      const el = document.querySelector('.chat-thread') as HTMLElement | null;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }

  /** Keep the in-memory trade copy in sync so navigating away/back is consistent. */
  private persistChatLocally() {
    if (this.tradeData) {
      this.tradeData = { ...this.tradeData, chat_messages: this.chatMessages };
    }
  }


  onNotesBlur(field: 'lessons_learned' | 'mistakes', value: string) {
    const docId = this.documentId;
    
    if (!docId) {
      console.error('Document ID is missing, cannot save notes.');
      return;
    }

    this.tradeService.updateTrade(docId, { data: { [field]: value } }).subscribe({
      next: (response) => {
        this.syncIdsFromResponse(response);
        this.tradeData = { ...this.tradeData, [field]: value };
        this.tradeSubject.next({ ...this.tradeData });
        this.cdr.detectChanges();
      },
      error: (err) => console.error('Greška pri čuvanju beleški:', err)
    });
  }

  /** Ažurira lokalne ID-eve nakon updateTrade response-a,
   *  jer Strapi 5 draft/publish mehanizam može vratiti drugi numerički ID
   *  nego što je frontend prethodno učitao. */
  private syncIdsFromResponse(response: any) {
    if (response?.data?.id && response.data.id !== this.tradeData?.id) {
      const oldId = this.tradeData?.id;
      const newId = response.data.id;
      if (this.tradeData) {
        this.tradeData.id = newId;
      }
      this.tradeId = String(newId);
      this.idTrade = String(newId);
    }
    if (response?.data?.documentId && response.data.documentId !== this.documentId) {
      this.documentId = response.data.documentId;
    }
  }

  // ---- Tags Methods ----

  /** Učitava sve tagove dostupne korisniku */
  loadAllTags() {
    this.tradeService.getTags().subscribe({
      next: (tags) => {
        this.allTags = tags;
      },
      error: (err) => console.error('Greška pri učitavanju tagova:', err)
    });
  }

  /** Proverava da li je tag selektovan */
  isTagSelected(tagId: number): boolean {
    return this.selectedTagIds.includes(tagId);
  }

  /** Toggle-uje tag (dodaje/uklanja) i odmah čuva */
  toggleTag(tag: any, event?: Event) {
    if (event) {
      event.stopPropagation();
    }

    const tagId = tag.id;
    const idx = this.selectedTagIds.indexOf(tagId);
    
    if (idx >= 0) {
      // Ukloni tag
      this.selectedTagIds = this.selectedTagIds.filter(id => id !== tagId);
      this.tags = this.tags.filter(t => t !== tag.name);
    } else {
      // Dodaj tag
      this.selectedTagIds = [...this.selectedTagIds, tagId];
      this.tags = [...this.tags, tag.name];
    }
    
    // Odmah sačuvaj promenu
    this.saveTagsToBackend();
  }

  /** Otvara/zatvara dropdown */
  toggleTagsDropdown(event?: Event) {
    if (event) {
      event.stopPropagation();
    }
    if (this.tagsDropdownOpen) {
      this.tagsDropdownOpen = false;
    } else {
      this.tagsDropdownOpen = true;
    }
  }

  /** Zatvara dropdown kada se klikne van njega (na prazno polje) */
  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent) {
    if (this.tagsDropdownOpen) {
      const target = event.target as HTMLElement;
      const isClickInsideDropdown = target.closest('.tags-dropdown');
      const isClickOnTrigger = target.closest('.tags-trigger');
      
      if (!isClickInsideDropdown && !isClickOnTrigger) {
        this.tagsDropdownOpen = false;
        this.saveTagsToBackend();
      }
    }
  }

  /** Poziva se kad korisnik kuca u search polje */
  onTagSearchChange() {
    // Samo osvežava filteredTags kroz getter
  }

  /** Čuva selektovane tagove na backend */
  saveTagsToBackend() {
    const docId = this.documentId;
    
    if (!docId) {
      console.error('Document ID is missing, cannot save tags.');
      return;
    }

    // Strapi 5: za manyToMany relaciju šaljemo niz ID-eva
    this.tradeService.updateTrade(docId, { data: { tags: this.selectedTagIds } }).subscribe({
      next: (response) => {
        this.syncIdsFromResponse(response);
        this.tradeData = { ...this.tradeData, tags: this.selectedTagIds };
        this.tradeSubject.next({ ...this.tradeData });
        this.cdr.detectChanges();
      },
      error: (err) => console.error('Greška pri čuvanju tagova:', err)
    });
  }

  /** Filtrira tagove dok korisnik kuca */
  get filteredTags(): any[] {
    if (!this.newTagName) {
      return this.allTags;
    }
    return this.allTags.filter(t => 
      t.name?.toLowerCase().includes(this.newTagName.toLowerCase())
    );
  }

  /** Kreira novi tag */
  createNewTag() {
    const name = this.newTagName?.trim();
    if (!name) return;

    // Proveri da li već postoji
    const existing = this.allTags.find(t => 
      t.name?.toLowerCase() === name.toLowerCase()
    );
    if (existing) {
      // Ako već postoji, samo ga selektuj
      if (!this.isTagSelected(existing.id)) {
        this.toggleTag(existing);
      }
      this.newTagName = '';
      return;
    }

    this.creatingTag = true;
    this.tradeService.createTag(name).subscribe({
      next: (newTag) => {
        this.allTags.push(newTag);
        this.toggleTag(newTag);
        this.newTagName = '';
        this.creatingTag = false;
      },
      error: (err) => {
        console.error('Greška pri kreiranju taga:', err);
        this.creatingTag = false;
      }
    });
  }

  analyzeTradeWithAI() {
    if (!this.tradeData) {
      console.error('No trade data available for AI analysis.');
      return;
    }

    this.analyzing = true;
    this.aiReviewResult = null;

    const docId = this.documentId;

        const tradeDetails = `
Instrument: ${this.tradeService.getTradeData(this.tradeData, 'instrument_name') || 'N/A'}
Direction: ${this.tradeService.getTradeData(this.tradeData, 'direction') || 'N/A'}
Profit/Loss: ${this.tradeService.getTradeData(this.tradeData, 'profit_loss') ?? 'N/A'}
Entry Price: ${this.tradeService.getTradeData(this.tradeData, 'entry_price') || 'N/A'}
Exit Price: ${this.tradeService.getTradeData(this.tradeData, 'exit_price') || 'N/A'}
Lot Size: ${this.tradeService.getTradeData(this.tradeData, 'lot_size') || 'N/A'}
Entry Time: ${this.tradeService.getTradeData(this.tradeData, 'entry_time') || 'N/A'}
Exit Time: ${this.tradeService.getTradeData(this.tradeData, 'exit_time') || 'N/A'}
Close Reason: ${this.tradeService.getTradeData(this.tradeData, 'close_reason') || 'N/A'}
Pre-Trade Emotion: ${this.tradeService.getTradeData(this.tradeData, 'pre_trade_emotion') || 'N/A'}
Post-Trade Emotion: ${this.tradeService.getTradeData(this.tradeData, 'post_trade_emotion') || 'N/A'}
Lessons Learned: ${this.lessonsLearned || 'None'}
Mistakes: ${this.mistakes || 'None'}
Tags: ${this.tags.join(', ') || 'No tags'}`;

        const message = `Analyze the following trading journal entry and provide a concise review, strengths, weaknesses, and potential improvements. Keep the review to a maximum of 250 words. Do not add any styling to the text like bold, ul, li, etc. Return only plain text.

Trade Details:
${tradeDetails}`;

    // Koristimo AgentService koji poziva backend /api/agent/analyze
    // Backend izvlaci korisnika iz JWT tokena i API kljuc iz baze
    this.agentService.analyze({
      userId: '',
      message,
      intent: {
        type: 'performance_report',
        pair: this.instrument_name || null,
        timeframe: null,
        userThesis: `Review of trade: ${this.instrument_name || 'Unknown'}`,
        trading_style: 'day_trading'
      },
      context: {
        accountBalance: 0,
        recentTradesSummary: `Reviewing single trade: ${this.instrument_name || 'Unknown'}`,
        disciplineScore: 0,
        dailyTradeCount: 0,
        dailyMaxTrades: 0
      }
    }).subscribe({
      next: (response) => {
        this.aiReviewResult = response.analysis || 'No response generated.';
        this.analyzing = false;

        // Sacuvaj AI review u backend
        if (docId && this.aiReviewResult) {
          this.tradeService.updateTrade(docId, { data: { ai_review: this.aiReviewResult } }).subscribe({
            next: (res) => {
              this.syncIdsFromResponse(res);
              this.tradeData = { ...this.tradeData, ai_review: this.aiReviewResult };
              this.tradeSubject.next({ ...this.tradeData });
            },
            error: (err) => console.error('Error saving AI review to backend:', err)
          });
        }
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('Error during AI analysis via backend:', err);
        this.aiReviewResult = 'Failed to generate AI review. Please ensure your API key is configured in Settings and try again.';
        this.analyzing = false;
        this.cdr.detectChanges();
      }
    });
  }
}

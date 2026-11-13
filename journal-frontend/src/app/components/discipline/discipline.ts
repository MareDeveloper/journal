import { Component, OnInit, OnDestroy, ChangeDetectorRef, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule, ActivatedRoute, Router } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { Navbar } from '../navbar/navbar';
import { TradingPlanService, TradingPlan, CheckListItem, Tag, Strategy, PlanAnalysis, ZoneAnalysisItem, AiZoneAnalysis, StylePreset } from '../../core/services/trading-plan.service';
import { AuthService } from '../../core/services/auth.service';
import { AiMonitorService } from '../../core/services/ai-monitor.service';
import { ToastService } from '../../core/services/toast.service';
import { TradeRulesService, TradeRule } from '../../core/services/trade-rules.service';
import { ConfirmDialog } from '../confirm-dialog/confirm-dialog';
import { ToastContainer } from '../toast-container/toast-container';

type SessionWindow = { label: string; from: number; to: number; crosses: boolean };

/**
 * Session windows in UTC — single source for the whole component.
 *
 * Module-level (not an instance field) because template expressions call helpers like
 * `sessionLabel` through `Array.map`, which passes them UNBOUND: inside such a helper
 * `this` is `undefined`. Reading the map from module scope keeps those helpers safe.
 */
const SESSION_WINDOWS_UTC: Record<string, SessionWindow> = {
  asia: { label: 'Asia', from: 0, to: 540, crosses: false },
  australia: { label: 'Australia', from: 1260, to: 360, crosses: true },
  london: { label: 'London', from: 420, to: 960, crosses: false },
  newyork: { label: 'New York', from: 720, to: 1260, crosses: false },
};

@Component({
  selector: 'app-discipline',
  standalone: true,
  imports: [CommonModule, RouterModule, Navbar, FormsModule, ConfirmDialog, ToastContainer],
  templateUrl: './discipline.html',
  styleUrl: './discipline.scss',
})
export class Discipline implements OnInit, OnDestroy {
  @ViewChild('confirmDialog') confirmDialog!: ConfirmDialog;

  // Plan data
  plan: TradingPlan = {
    checklistItems: [],
    tags: [],
    strategies: [],
  };

  // UI state for adding items
  newChecklistText: string = '';
  newTagName: string = '';
  showAddTagInput: boolean = false;

  // New strategy form
  showStrategyForm: boolean = false;
  editingStrategy: Strategy | null = null;
  strategyFormTitle: string = '';
  strategyFormDesc: string = '';
  strategyFormTagIds: string[] = [];
  strategyFormFile: File | null = null;
  strategyFormImagePreview: string | null = null;
  strategyFormImageUrl: string | null = null;
  strategyFormImageId: number | null = null;

  // Entry zone fields — multiple zones supported (opciono — ako su prazni, strategija je samo opisna)
  strategyFormZones: { min: string; max: string }[] = [];

  // Trading style
  strategyFormStyle: string = 'combined';
  readonly styleOptions: { value: string; label: string }[] = [
    { value: 'swing', label: 'Swing Trading (EMAs, trend, VWAP)' },
    { value: 'day_trading', label: 'Day Trading (S&D zones, VWAP, RSI)' },
    { value: 'scalping', label: 'Scalping (fast entries, immediate rejection)' },
    { value: 's_and_r', label: 'Support & Resistance (structural levels)' },
    { value: 's_and_d', label: 'Supply & Demand (volume zones only)' },
    { value: 'combined', label: 'Combined (all levels equally)' },
  ];

  /**
   * Preseti po stilu sa backend-a. Drže UI i engine na istim vrednostima: kada korisnik
   * izabere npr. `scalping`, forma se popuni RR-om, gates-ima, izlazom i sesijama koje
   * backend STVARNO primenjuje (STYLE_PROFILES).
   */
  stylePresets: Record<string, StylePreset> = {};
  /** Sažetak primenjenog preseta (prikazuje se pod selektom stila). */
  stylePresetInfo: string = '';

  // Risk:Reward Ratio (opciono — ako je null/0, PE dinamički računa)
  strategyFormRR: number | null = null;

  // Timeframe
  strategyFormTimeframe: string = '15m';
  readonly timeframeOptions: { value: string; label: string }[] = [
    { value: '5m', label: '5 minutes (scalping)' },
    { value: '15m', label: '15 minutes (intraday)' },
    { value: '1H', label: '1 hour (swing)' },
    { value: '4H', label: '4 hours (swing)' },
    { value: '1D', label: '1 day (position)' },
  ];

  // Pair selection
  strategyFormPairs: string[] = [];
  /** Parovi koje je korisnik selektovao u Settings strani (učitava se na otvaranju forme) */
  availablePairs: string[] = [];
  /** Objašnjenje kada lista parova nije učitana (prazna ili greška) — da prazan dropdown ne izgleda kao bug. */
  pairsLoadError: string = '';
  strategyFormPairInput: string = '';

  // Auto-update zone toggle
  strategyFormAutoUpdate: boolean = false;

  // Trade-quality gates (per-strategy, opt-in)
  strategyFormEnforceRR: boolean = false;
  /** Trend-following strength: 'strict' | 'soft' | 'off' (default 'soft'). */
  strategyFormTrendMode: 'strict' | 'soft' | 'off' = 'soft';
  strategyFormConfirmation: boolean = false;
  strategyFormAvoidRange: boolean = false;

  // Inactive trading sessions (UTC windows) — user picks when the strategy is OFF
  strategyFormInactiveSessions: string[] = [];
  /**
   * Per-strategy: close 50% at 1R and move SL to breakeven, then trail the rest.
   * Ostaje ON kao prikaz; backend koristi vrednost SAMO ako je korisnik eksplicitno izabrao.
   */
  strategyFormPartialTp: boolean = true;
  /**
   * Da li je korisnik EKSPLICITNO izabrao partial TP u ovoj formi.
   *
   * Ako nije, strategija se ne izjašnjava i izlaznu politiku bira profil stila
   * (scalping = 100% na 1R). Bez ovog flag-a se „polje nije postavljeno" pretvaralo u
   * „korisnik želi 50% + BE", pa je partial TP + BE radio i kad ga strategija nije tražila.
   */
  strategyFormPartialTpTouched: boolean = false;

  readonly sessionOptions: { value: string; label: string }[] = [
    { value: 'asia', label: 'Asia' },
    { value: 'australia', label: 'Australia' },
    { value: 'london', label: 'London' },
    { value: 'newyork', label: 'New York' },
  ];

  /** Session windows in UTC (canonical definition — mirrors the backend). */
  private readonly sessionWindowsUtc: Record<string, { label: string; from: number; to: number; crosses: boolean }> = SESSION_WINDOWS_UTC;

  /** This browser's IANA timezone (e.g. "Europe/Zagreb"). */
  readonly browserTimeZone: string = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; }
    catch { return 'UTC'; }
  })();

  /** Offset (minutes) of a zone vs UTC for `at` (DST-aware). */
  private zoneOffsetMinutes(timeZone: string, at: Date = new Date()): number {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    const parts = dtf.formatToParts(at);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
    return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
  }

  private fmtMinutes(m: number): string {
    const norm = ((m % 1440) + 1440) % 1440;
    const hh = Math.floor(norm / 60).toString().padStart(2, '0');
    const mm = (norm % 60).toString().padStart(2, '0');
    return `${hh}:${mm}`;
  }

  /** A session window rendered in the browser's LOCAL time, e.g. "02:00–11:00". */
  sessionLocalWindow(id: string): { fromLabel: string; toLabel: string; crosses: boolean } | null {
    const s = this.sessionWindowsUtc[id];
    if (!s) return null;
    const off = this.zoneOffsetMinutes(this.browserTimeZone);
    const from = s.from + off;
    const to = s.to + off;
    return { fromLabel: this.fmtMinutes(from), toLabel: this.fmtMinutes(to), crosses: ((from % 1440) + 1440) % 1440 > ((to % 1440) + 1440) % 1440 };
  }

  /** "Asia (02:00–11:00 local)" — used in the session checkbox table. */
  sessionOptionLabel(id: string): string {
    const label = this.sessionWindowsUtc[id]?.label || id;
    const w = this.sessionLocalWindow(id);
    return w ? `${label} (${w.fromLabel}–${w.toLabel} local)` : label;
  }

  /** The canonical UTC window label, e.g. "00:00–09:00 UTC". */
  sessionUtcLabel(id: string): string {
    const s = this.sessionWindowsUtc[id];
    if (!s) return '';
    return `${this.fmtMinutes(s.from)}–${this.fmtMinutes(s.to)} UTC`;
  }


  // Upload state
  isUploading: boolean = false;
  uploadError: string | null = null;
  uploadMaxSize: number = 2 * 1024 * 1024; // 2MB

  // Save state
  isSaving: boolean = false;

  /**
   * Reason the LAST save was rejected (cleared on the next successful save).
   *
   * IMPORTANT: when a save is rejected the engines keep running the PREVIOUS plan while
   * the UI shows the new toggles — the user sees "OFF" but the bot still trades. This is
   * surfaced loudly instead of a generic toast.
   */
  saveError: {
    message: string;
    status: number | null;
    /** State that was being saved when it failed (id/title/toggles). */
    strategies: { id: string; title: string; active?: boolean; autoTradeEnabled?: boolean }[];
  } | null = null;

  // Trading Rules (user-authored, enforced by the engines at entry)
  rules: TradeRule[] = [];
  rulesLoading: boolean = false;
  rulesMessage: string = '';
  ruleBusyId: number | string | null = null;

  // AI Analysis
  isAnalyzing: boolean = false;
  analysisResult: PlanAnalysis | null = null;
  showAnalysis: boolean = false;

  // Zone Validation (Phase 0)
  isValidatingZones: boolean = false;

  // Zone detail modal
  showZoneDetail: boolean = false;
  selectedStrategyForDetail: Strategy | null = null;
  selectedZoneIndex: number = -1;

  // Store pending callback for confirmation dialog
  private pendingConfirmCallback: (() => void) | null = null;

  /** Zone min/max koje AI sugerise (dolazi iz query parametara sa AI Trader stranice) */
  pendingSuggestedZone: { strategyName: string; min: number; max: number } | null = null;

  /** Auto-Trade approval status (da li je owner odobrio auto-trade za ovog usera) */
  autoTradeApproved: boolean = false;

  /** Da li je auto-trade trenutno uključen na nekoj strategiji (samo jedna može) */
  hasAnyAutoTradeEnabled: boolean = false;

  constructor(
    private planService: TradingPlanService,
    private authService: AuthService,
    private aiMonitorService: AiMonitorService,
    private toastService: ToastService,
    private tradeRulesService: TradeRulesService,
    private cdr: ChangeDetectorRef,
    private route: ActivatedRoute,
    private router: Router
  ) {}

  ngOnInit() {
    // Proveri da li smo došli sa AI Trader stranice sa predlogom zone
    this.route.queryParams.subscribe(params => {
      if (params['action'] === 'apply-suggested-zone' && params['strategy'] && params['zoneMin'] && params['zoneMax']) {
        this.pendingSuggestedZone = {
          strategyName: params['strategy'],
          min: parseFloat(params['zoneMin']),
          max: parseFloat(params['zoneMax']),
        };
        // Očisti query parametre iz URL-a
        this.router.navigate([], { queryParams: {} });
      }
    });

    this.loadPlan();
    this.loadRules();
    // Preseti po stilu (backend = izvor istine) za auto-fill forme strategije.
    this.loadStylePresets();
    // Session-dependent UI must refresh by itself when a session window ends.
    this.startSessionTicker();
  }

  ngOnDestroy() {
    if (this.sessionTicker) {
      clearInterval(this.sessionTicker);
      this.sessionTicker = null;
    }
  }

  // ============================================================
  // TRADING STYLE PRESETS
  // ============================================================

  /** Učitaj presete po stilu sa backend-a (jedan izvor istine sa engine-ima). */
  private loadStylePresets() {
    this.planService.getStylePresets().subscribe({
      next: (presets) => {
        this.stylePresets = Object.fromEntries((presets || []).map((p) => [p.style, p]));
        // Ako je forma već otvorena sa izabranim stilom, prikaži njegov sažetak.
        this.stylePresetInfo = this.stylePresets[this.strategyFormStyle]?.summary || '';
        this.cdr.detectChanges();
      },
      error: () => {
        // Non-critical: forma radi i bez preseta (backend svejedno primenjuje profil).
        this.stylePresets = {};
      },
    });
  }

  /**
   * Korisnik je izabrao stil u formi.
   *
   * NOVA strategija: preset se primenjuje odmah — cilj je da izbor "scalping" sam
   * podesi sve što taj stil znači (RR, gates, izlaz, sesije, timeframe).
   * POSTOJEĆA strategija: preset se NE primenjuje tiho (pregazio bi sačuvane izbore);
   * prikaže se sažetak + dugme "Apply preset" u formi.
   */
  onStyleChange(style: string) {
    const preset = this.stylePresets[style];
    this.stylePresetInfo = preset?.summary || '';
    if (!preset) {
      this.cdr.detectChanges();
      return;
    }
    if (!this.editingStrategy) {
      this.applyStylePreset(preset);
    }
    this.cdr.detectChanges();
  }

  /**
   * Primeni preset na formu (dugme za postojeću strategiju + auto za novu).
   *
   * ⚠️ Preset NIKAD ne dira `strategyFormInactiveSessions`. To polje je korisnikova
   * odluka i čuva se u strategiji; stilski prozor (npr. scalping = samo London + New York)
   * engine primenjuje sam preko `isWithinStyleSessions`. Kada je preset upisivao
   * `['asia','australia']` u polje, checkbox-ovi su izgledali čekirani iako ih korisnik
   * nikad nije označio — i vraćali su se posle svakog „Apply preset".
   */
  applyStylePreset(preset?: StylePreset) {
    const p = preset || this.stylePresets[this.strategyFormStyle];
    if (!p) return;

    this.strategyFormStyle = p.style;
    this.strategyFormRR = p.riskRewardRatio;
    this.strategyFormTimeframe = p.timeframe;
    this.strategyFormEnforceRR = p.enforceTargetRR;
    this.strategyFormAvoidRange = p.avoidRangingMarket;
    this.strategyFormConfirmation = p.requireConfirmationCandle;
    this.strategyFormTrendMode = p.trendMode;
    this.strategyFormPartialTp = p.partialTpEnabled;
    this.strategyFormPartialTpTouched = true;
    this.stylePresetInfo = p.summary;
    this.toastService.success(`Applied the "${p.style}" preset.`);
    this.cdr.detectChanges();
  }

  /** Postoji li preset za trenutno izabrani stil (za dugme u formi). */
  get hasStylePreset(): boolean {
    return !!this.stylePresets[this.strategyFormStyle];
  }

  /** Da li je AI trenutno piše predlog (blokira dugme). */
  draftingStrategy: boolean = false;
  /** Info/upozorenje posle generisanja. */
  draftInfo: string = '';
  draftError: string = '';

  /**
   * AI predlog naslova + opisa za izabrani stil.
   *
   * - opis nastaje iz ISTIH pravila koje engine primenjuje (STYLE_PROFILES), pa ne
   *   sadrži kriterijume koje mašina ne proverava;
   * - nikada ne briše tekst koji je korisnik već uneo bez pitanja: ako polja nisu
   *   prazna, traži eksplicitnu potvrdu pre zamene;
   * - korisnik tekst posle može slobodno menjati (textareas ostaju uređene).
   */
  /**
   * AI piše OPIS iz naslova koji je korisnik uneo.
   *
   * Naslov se NE menja — on je izvor strategije. Prekratak naslov ("Breakout") se
   * odbija PRE zahteva: bez namere u naslovu LLM spoji dva suprotna setup-a
   * (compression PRE proboja i retest POSLE) i opis postane kontradiktoran.
   */
  /**
   * Mirror backend `validateStrategyTitle()` — isti uslovi, ista poruka.
   *
   * Duplirano namerno: korisnik treba da vidi problem DOK kuca, a ne posle round-tripa.
   * Backend ostaje autoritet (proverava ponovo), pa ova funkcija ne sme biti stroža.
   */
  strategyTitleIssue(title: string): string {
    const text = (title || '').trim();
    if (!text) return 'Enter a strategy title — the setup is written from it.';

    const words = text.split(/\s+/).filter(Boolean);
    if (words.length < 3) {
      return `The title is too short (${words.length} word${words.length === 1 ? '' : 's'}). ` +
        'A one-word title does not say what to trade, so the setup ends up contradictory. ' +
        'Add context, e.g. "15m Support Breakout and Close" instead of "Breakout".';
    }

    const subject = /\b(zone|zones|level|levels|support|resistance|supply|demand|ema|vwap|trend|range|breakout|break|pullback|retest|rejection|engulfing|pin\s?bar|hammer|doji|structure|swing|high|low)\b/i;
    if (!subject.test(text)) {
      return 'The title does not name what the setup trades. Mention the level or pattern, e.g. ' +
        '"5m Trend Pullback to Zone", "15m Support Breakout and Close".';
    }

    const context = /\b(\d+\s*(m|h|min|d|hour|day|minute)s?|[1-4]h|daily|weekly|\d{1,2}\s*:\s*\d{1,2}|long|short|buy|sell|continuation|reversal|close|confirm\w*|reject\w*)\b/i;
    if (!context.test(text)) {
      return 'The title has no context. Add a timeframe or the action, e.g. ' +
        '"15m Support Breakout and Close", "5m Zone Rejection".';
    }

    return '';
  }

  /** Da li naslov prolazi proveru (za disabled stanje dugmeta). */
  get canDraftFromTitle(): boolean {
    return this.strategyTitleIssue(this.strategyFormTitle) === '';
  }

  generateStrategyDraft() {
    if (this.draftingStrategy) return;

    const title = this.strategyFormTitle.trim();
    const titleIssue = this.strategyTitleIssue(title);
    if (titleIssue) {
      this.draftError = titleIssue;
      this.cdr.detectChanges();
      return;
    }
    this.draftError = '';
    // Opis je kriterijum po kome engine odlučuje o trejdovima — nikad ga ne prekrivaj tiho.
    if (this.strategyFormDesc.trim()) {
      const ok = typeof window !== 'undefined'
        ? window.confirm(`Replace the current description with a setup written for "${title}"?`)
        : true;
      if (!ok) return;
    }

    this.draftingStrategy = true;
    this.draftInfo = '';
    this.draftError = '';

    this.planService
      .draftStrategy({
        title,
        style: this.strategyFormStyle,
        timeframe: this.strategyFormTimeframe,
        pairs: this.strategyFormPairs.length > 0 ? this.strategyFormPairs : this.availablePairs,
        riskRewardRatio: this.strategyFormRR && this.strategyFormRR > 0 ? this.strategyFormRR : null,
      })
      .subscribe({
        next: (draft) => {
          this.draftingStrategy = false;
          // Samo opis — naslov ostaje onaj koji je korisnik uneo.
          if (draft?.description) this.strategyFormDesc = draft.description;
          this.draftInfo =
            draft?.source === 'ai'
              ? `Setup written for "${title}". Check the trigger, entry and stop before saving.`
              : `Written from the title without AI (${draft?.fallbackReason || 'AI not available'}). Review it before saving.`;
          this.cdr.detectChanges();
        },
        error: (err) => {
          this.draftingStrategy = false;
          this.draftError =
            err?.error?.error?.message || err?.error?.message || 'Could not generate the strategy draft.';
          this.cdr.detectChanges();
        },
      });
  }

  // ============================================================
  // TRADING RULES
  // ============================================================

  /** Load the user's rules. Failures are non-blocking — the page still works. */
  loadRules() {
    this.rulesLoading = true;
    this.rulesMessage = '';
    this.tradeRulesService.list().subscribe({
      next: (res) => {
        this.rules = res?.data || [];
        this.rulesLoading = false;
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.rulesLoading = false;
        // Surface the real reason (403 → the route is not granted, 401 → session):
        // a silent empty list looks exactly like "no rules yet" and hides the bug.
        const msg =
          err?.error?.error?.message || err?.error?.message || '';
        this.rulesMessage =
          err?.status === 403
            ? 'Could not load your rules: this API call is not permitted. Check the Trade Rules route permissions on the server.'
            : msg || 'Could not load your rules.';
        this.rules.length = 0;
        this.cdr.detectChanges();
      },
    });
  }

  /** Enable / disable a rule. */
  toggleRule(rule: TradeRule) {
    if (this.ruleBusyId === rule.id) return;
    this.ruleBusyId = rule.id;
    this.rulesMessage = '';

    const next = !rule.enabled;
    this.tradeRulesService.setEnabled(rule.id, next).subscribe({
      next: () => {
        rule.enabled = next;
        this.ruleBusyId = null;
        this.toastService.success(next ? 'Rule enabled.' : 'Rule turned off.');
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.ruleBusyId = null;
        this.rulesMessage = err?.error?.error?.message || 'Could not update the rule.';
        this.cdr.detectChanges();
      },
    });
  }

  /** Delete a rule after an explicit confirmation. */
  confirmDeleteRule(rule: TradeRule) {
    if (this.ruleBusyId === rule.id) return;
    this.ruleBusyId = rule.id;

    this.tradeRulesService.remove(rule.id).subscribe({
      next: () => {
        this.rules = this.rules.filter((r) => r.id !== rule.id);
        this.ruleBusyId = null;
        this.toastService.success('Rule deleted.');
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.ruleBusyId = null;
        this.rulesMessage = err?.error?.error?.message || 'Could not delete the rule.';
        this.cdr.detectChanges();
      },
    });
  }

  // ============================================================
  // DATA LOADING
  // ============================================================
  private loadPlan() {
    this.planService.getMine().subscribe({
      next: (plan) => {
        this.plan = plan;
        this.checkAutoTradeEnabled();
        this.cdr.detectChanges();

        // Ako postoji pendingSuggestedZone sa AI Trader stranice,
        // automatski otvori strategiju i popuni zone
        if (this.pendingSuggestedZone) {
          const pending = this.pendingSuggestedZone;
          this.pendingSuggestedZone = null;

          // Pronađi strategiju po imenu
          const strategy = this.plan.strategies.find(
            s => s.title.toLowerCase() === pending.strategyName.toLowerCase()
          );

          if (strategy) {
            // Otvori formu za edit te strategije
            this.openEditStrategyForm(strategy);

            // Ako strategija već ima zone, dodaj novu ili zameni prvu
            if (this.strategyFormZones.length > 0) {
              // Zameni prvu zonu sa predloženom
              this.strategyFormZones[0] = {
                min: String(pending.min),
                max: String(pending.max),
              };
            } else {
              this.strategyFormZones = [
                { min: String(pending.min), max: String(pending.max) },
              ];
            }

            this.toastService.info(`AI suggested zone ${pending.min} - ${pending.max} for "${strategy.title}". Review and save if desired.`);
          } else {
            this.toastService.info(`Strategy "${pending.strategyName}" not found. Create it with the suggested zone ${pending.min} - ${pending.max}.`);
            // Otvori praznu formu za novu strategiju sa popunjenom zonom
            this.openNewStrategyForm();
            this.strategyFormTitle = pending.strategyName;
            this.strategyFormZones = [
              { min: String(pending.min), max: String(pending.max) },
            ];
          }

          this.cdr.detectChanges();
        }
      },
      error: (err) => {
        console.error('[Discipline] Failed to load trading plan:', err);
        this.toastService.error('Failed to load trading plan. Please refresh the page.');
      },
    });
  }

  private autoSave() {
    // Use setTimeout to avoid ExpressionChangedAfterItHasBeenCheckedError
    // by deferring state changes outside of Angular's current change detection cycle
    setTimeout(() => {
      this.isSaving = true;
      // Snapshot the EXACT state we are about to persist, so a rejected save can be
      // reported together with the values that did not reach the database.
      const snapshot = this.plan.strategies.map((s) => ({
        id: s.id,
        title: s.title,
        active: s.active,
        autoTradeEnabled: s.autoTradeEnabled,
      }));

      this.planService.saveMine({
        checklistItems: this.plan.checklistItems,
        tags: this.plan.tags,
        strategies: this.plan.strategies,
      }).subscribe({
        next: () => {
          this.isSaving = false;
          this.saveError = null;
          this.cdr.detectChanges();
        },
        error: (err) => {
          this.isSaving = false;

          // A trade engine acting on the OLD plan is a trading risk, not a cosmetic
          // problem — so a failed save must be loud and specific, never a generic toast.
          const body = err?.error || {};
          const details: string[] =
            (Array.isArray(body?.errors) && body.errors) ||
            (body?.error?.details?.errors ? body.error.details.errors : []) ||
            [];
          const message =
            details.length > 0
              ? details.join(' · ')
              : body?.error?.message || body?.message || err?.message || 'Unknown error';

          this.saveError = {
            message,
            strategies: snapshot,
            status: err?.status ?? null,
          };
          console.error('[Discipline] Auto-save failed:', err);
          this.toastService.error(
            'Save FAILED — the engine is still using the PREVIOUS settings. ' +
            'Fix the error shown on the page and save again.'
          );
          this.cdr.detectChanges();
        },
      });
    });
  }

  /**
   * Retry the pending save (see `saveError`).
   *
   * The plan only reaches the engines when the server accepts it; when the server
   * rejects it the UI keeps showing the new toggles while the engines keep the old
   * ones. This button re-sends the CURRENT plan so the two can be re-aligned once the
   * reported problem (e.g. a missing zone value) is fixed.
   */
  retrySave() {
    this.autoSave();
  }

  /**
   * Check if auto-trade is approved for this user and if any strategy has it enabled.
   *
   * ⚠️ Mirror the BACKEND's ownership rule exactly: a strategy only owns the
   * single auto-trade slot when it is BOTH `autoTradeEnabled === true` AND
   * `active !== false` (see auto-trader.ts / trading-sessions.ts / zone-parser.ts).
   * Counting an INACTIVE strategy here used to leave `hasAnyAutoTradeEnabled` true
   * forever — so once a user disabled the old strategy and added a new one, the new
   * strategy's toggle stayed `[disabled]` and auto-trade could not be switched on
   * until the old strategy was DELETED.
   */
  private checkAutoTradeEnabled() {
    // Check auto-trade approval status from auth service
    this.autoTradeApproved = this.authService.hasAutoTradeAccess();

    // Check if any ACTIVE strategy has auto-trade enabled
    this.hasAnyAutoTradeEnabled = this.plan.strategies.some(
      s => s.autoTradeEnabled === true && s.active !== false
    );
  }

  /** Toggle auto-trade on a strategy (mutually exclusive - only one can be enabled) */
  toggleAutoTrade(index: number, event: any) {
    const checked = event.target.checked;
    const strategy = this.plan.strategies[index];
    if (!strategy) return;

    // Ne dozvoli uključivanje na inaktivnoj strategiji
    if (checked && strategy.active === false) {
      this.toastService.error('Activate the strategy first before enabling auto-trade.');
      event.target.checked = false;
      return;
    }

    if (checked) {
      // Turning ON: disable all others first (an auto-trade slot is exclusive)
      this.plan.strategies.forEach((s, i) => {
        if (i !== index) {
          s.autoTradeEnabled = false;
        }
      });
      strategy.autoTradeEnabled = true;
    } else {
      strategy.autoTradeEnabled = false;
    }

    // Recompute from state instead of trusting `checked` — keeps this flag
    // consistent with the backend's `autoTradeEnabled && active !== false` rule.
    this.checkAutoTradeEnabled();
    this.cdr.detectChanges();
    this.autoSave();
  }

  /** Get the strategy that has auto-trade enabled (if any) */
  getAutoTradeStrategy(): Strategy | undefined {
    return this.plan.strategies.find(s => s.autoTradeEnabled === true);
  }

  // ============================================================
  // CHECKLIST
  // ============================================================
  addChecklistItem() {
    const text = this.newChecklistText.trim();
    if (!text) return;
    this.plan.checklistItems.push({ text, checked: false });
    this.newChecklistText = '';
    this.autoSave();
  }

  removeChecklistItem(index: number) {
    this.plan.checklistItems.splice(index, 1);
    this.autoSave();
  }

  toggleChecklistItem(index: number) {
    this.plan.checklistItems[index].checked = !this.plan.checklistItems[index].checked;
    this.autoSave();
  }

  // ============================================================
  // TAGS
  // ============================================================
  addTag() {
    const name = this.newTagName.trim();
    if (!name) return;
    // Avoid duplicates
    if (this.plan.tags.some(t => t.name.toLowerCase() === name.toLowerCase())) {
      this.toastService.error('Tag already exists');
      return;
    }
    this.plan.tags.push({ id: crypto.randomUUID(), name });
    this.newTagName = '';
    this.showAddTagInput = false;
    this.autoSave();
  }

  removeTag(index: number) {
    const removedTag = this.plan.tags[index];
    this.plan.tags.splice(index, 1);
    // Also remove this tag from all strategies
    this.plan.strategies.forEach(s => {
      s.tagIds = s.tagIds.filter(id => id !== removedTag.id);
    });
    this.autoSave();
  }

  // ============================================================
  // STRATEGIES
  // ============================================================
  openNewStrategyForm() {
    this.editingStrategy = null;
    this.strategyFormTitle = '';
    this.strategyFormDesc = '';
    this.strategyFormTagIds = [];
    this.strategyFormFile = null;
    this.strategyFormImagePreview = null;
    this.strategyFormImageUrl = null;
    this.strategyFormImageId = null;
    this.strategyFormZones = [];
    this.strategyFormStyle = 'combined';
    this.strategyFormRR = null;
    this.strategyFormTimeframe = '15m';
    this.strategyFormPairs = [];
    this.strategyFormPairInput = '';
    this.strategyFormAutoUpdate = false;
    // Reset EVERY per-strategy toggle. Missing any of these leaks the previously
    // edited strategy's settings into the new one — e.g. editing a strategy with
    // `inactiveSessions: ['asia']` and then adding a new strategy used to carry
    // ['asia'] over, so the new strategy was silently session-gated.
    this.strategyFormEnforceRR = false;
    this.strategyFormTrendMode = 'soft';
    this.strategyFormConfirmation = false;
    this.strategyFormAvoidRange = false;
    this.strategyFormInactiveSessions = [];
    this.strategyFormPartialTp = true; // default ON
    this.strategyFormPartialTpTouched = false;
    this.stylePresetInfo = this.stylePresets[this.strategyFormStyle]?.summary || '';
    this.draftInfo = '';
    this.draftError = '';
    this.uploadError = null;
    this.showStrategyForm = true;
    this.loadAvailablePairs();
  }

  openEditStrategyForm(strategy: Strategy) {
    this.editingStrategy = strategy;
    this.strategyFormTitle = strategy.title;
    this.strategyFormDesc = strategy.description;
    this.strategyFormTagIds = [...strategy.tagIds];
    this.strategyFormStyle = strategy.style || 'combined';
    this.stylePresetInfo = this.stylePresets[this.strategyFormStyle]?.summary || '';
    this.draftInfo = '';
    this.draftError = '';
    this.strategyFormFile = null;
    this.strategyFormImagePreview = null;
    this.strategyFormImageUrl = strategy.imageUrl || null;
    this.strategyFormImageId = strategy.imageId || null;
    // Load zones from strategy — if old entryZoneMin/entryZoneMax exist, convert them
    if (strategy.zones && strategy.zones.length > 0) {
      this.strategyFormZones = strategy.zones.map(z => ({ 
        min: z.min !== undefined ? String(z.min) : '', 
        max: z.max !== undefined ? String(z.max) : '' 
      }));
    } else if (strategy.entryZoneMin !== undefined && strategy.entryZoneMax !== undefined) {
      this.strategyFormZones = [{ 
        min: String(strategy.entryZoneMin), 
        max: String(strategy.entryZoneMax) 
      }];
    } else {
      this.strategyFormZones = [];
    }
    this.strategyFormRR = strategy.riskRewardRatio ?? null;
    this.strategyFormPairs = strategy.pairs ? [...strategy.pairs] : [];
    this.strategyFormTimeframe = strategy.timeframe || '15m';
    this.strategyFormAutoUpdate = strategy.autoUpdateZones || false;
    this.strategyFormEnforceRR = strategy.enforceTargetRR || false;
    // Legacy zapisi imaju samo `trendFollowingOnly` (bez trendMode); novi default je
    // 'soft' (neutral prolazi), a `trendFollowingOnly: true` je tada tražio strogo.
    this.strategyFormTrendMode = strategy.trendMode
      || (strategy.trendFollowingOnly === true ? 'soft' : 'off');
    this.strategyFormConfirmation = strategy.requireConfirmationCandle || false;
    this.strategyFormAvoidRange = strategy.avoidRangingMarket || false;
    this.strategyFormInactiveSessions = strategy.inactiveSessions ? [...strategy.inactiveSessions] : [];
    this.strategyFormPartialTp = strategy.partialTpEnabled !== false;
    // Eksplicitno je samo ako je strategija to stvarno zapisala; legacy zapisi bez
    // polja prepuštaju odluku profilu stila.
    this.strategyFormPartialTpTouched = (strategy as any).partialTpExplicit === true;
    this.strategyFormPairInput = '';
    this.uploadError = null;
    this.showStrategyForm = true;
    this.loadAvailablePairs();
  }

  closeStrategyForm() {
    this.showStrategyForm = false;
    this.editingStrategy = null;
    this.strategyFormFile = null;
    this.strategyFormImagePreview = null;
    this.strategyFormZones = [];
    this.strategyFormStyle = 'combined';
    this.strategyFormRR = null;
    this.strategyFormTimeframe = '15m';
    this.strategyFormPairs = [];
    this.strategyFormPairInput = '';
    this.strategyFormAutoUpdate = false;
    this.strategyFormEnforceRR = false;
    this.strategyFormTrendMode = 'soft';
    this.strategyFormConfirmation = false;
    this.strategyFormAvoidRange = false;
    this.strategyFormInactiveSessions = [];
    this.strategyFormPartialTp = true;
    this.uploadError = null;
  }

  onStrategyImageSelected(event: any) {
    const file = event.target.files?.[0];
    if (!file) return;

    // Validate size (2MB max)
    if (file.size > this.uploadMaxSize) {
      this.uploadError = 'Image must be less than 2MB';
      return;
    }

    // Validate type
    if (!file.type.startsWith('image/')) {
      this.uploadError = 'Only image files are allowed';
      return;
    }

    this.uploadError = null;
    this.strategyFormFile = file;

    // Preview — FileReader runs outside Angular zone, so trigger change detection
    const reader = new FileReader();
    reader.onload = (e) => {
      this.strategyFormImagePreview = e.target?.result as string;
      this.cdr.detectChanges();
    };
    reader.readAsDataURL(file);
  }

  removeSelectedImage() {
    this.strategyFormFile = null;
    this.strategyFormImagePreview = null;
    this.strategyFormImageUrl = null;
    this.strategyFormImageId = null;
    this.cdr.detectChanges();
  }

  // ============================================================
  // Inactive trading sessions (soft gate) — evaluated in LOCAL time
  // ============================================================

  /**
   * A ticking clock so session-dependent UI (strategy card, presets hint) updates the
   * moment a session window opens or closes — without a page refresh or a server push.
   * Bumped every 30s; all session getters read `nowBasis` instead of `new Date()`.
   */
  nowBasis: Date = new Date();
  private sessionTicker: any = null;

  private startSessionTicker() {
    if (this.sessionTicker) return;
    this.sessionTicker = setInterval(() => {
      this.nowBasis = new Date();
      this.cdr.detectChanges();
    }, 30_000);
  }

  /** Minutes since UTC midnight for the current tick. */
  private nowUtcMinutes(): number {
    return this.nowBasis.getUTCHours() * 60 + this.nowBasis.getUTCMinutes();
  }

  /** Is `id` running right now (UTC windows, DST-independent)? */
  isSessionActiveNow(id: string): boolean {
    const s = this.sessionWindowsUtc[id];
    if (!s) return false;
    const m = this.nowUtcMinutes();
    return s.crosses ? m >= s.from || m < s.to : m >= s.from && m < s.to;
  }

  /**
   * Sessions the SELECTED STYLE trades in (from the backend preset), or [] when the
   * style has no session window (day_trading, swing, S/R, S&D, combined).
   */
  /**
   * Sessions the strategy's STYLE never trades (from the backend preset).
   *
   * Deliberately separate from the user's `inactiveSessions`. Whether this window is a
   * hard veto or only a DEFAULT is reported by `styleSessionWindowMandatory()`
   * (advisory styles — e.g. scalping — yield to the user's own checkboxes).
   */
  styleBlockedSessions(style?: string | null): string[] {
    const key = String(style || '').toLowerCase();
    const preset = this.stylePresets[key];
    if (!preset) return [];
    const blocked = Array.isArray(preset.styleBlockedSessions) ? preset.styleBlockedSessions : [];
    return blocked.filter((id) => this.sessionWindowsUtc[id]);
  }

  /**
   * Is the style's session window a HARD veto (`true`) or just a DEFAULT (`false`)?
   * Advisory styles (scalping) only apply while the user has not chosen sessions of
   * their own — so the UI must not claim "cannot be toggled off" for them.
   */
  styleSessionWindowMandatory(style?: string | null): boolean {
    const key = String(style || '').toLowerCase();
    const preset = this.stylePresets[key];
    if (!preset) return false;
    return preset.styleSessionWindowMandatory === true;
  }

  /**
   * Does the style window still apply to this strategy? Only when the style has a
   * window AND (it is mandatory OR the user has not picked sessions themselves).
   */
  styleWindowApplies(style?: string | null, userInactiveSessions?: string[] | null): boolean {
    if (this.styleBlockedSessions(style).length === 0) return false;
    if (this.styleSessionWindowMandatory(style)) return true;
    return !(Array.isArray(userInactiveSessions) && userInactiveSessions.length > 0);
  }

  /** Sessions the strategy's style DOES trade (complement of `styleBlockedSessions`). */
  styleAllowedSessions(style?: string | null): string[] {
    const blocked = this.styleBlockedSessions(style);
    if (blocked.length === 0) return [];
    return this.sessionOptions.map((o) => o.value).filter((id) => !blocked.includes(id));
  }

  /** Sessions the strategy effectively does NOT trade (user's inactive + style window). */
  effectiveBlockedSessions(strategy: Strategy): string[] {
    const userBlocked = Array.isArray(strategy.inactiveSessions) ? strategy.inactiveSessions : [];
    // Only add the style window when it actually applies (advisory styles yield).
    if (!this.styleWindowApplies(strategy.style, userBlocked)) return Array.from(new Set(userBlocked));
    return Array.from(new Set([...userBlocked, ...this.styleBlockedSessions(strategy.style)]));
  }

  /**
   * Why this strategy is paused RIGHT NOW, or null when it is free to trade.
   *
   * Two causes, reported separately so the card can explain itself:
   *  - 'style_window' → the trading style only trades certain sessions (scalping)
   *  - 'inactive'     → the user unticked this session on the strategy
   */
  strategyPauseNow(strategy: Strategy): { cause: 'inactive' | 'style_window'; sessionLabel: string; resumesAt: string } | null {
    const userBlockedNow = Array.isArray(strategy.inactiveSessions) ? strategy.inactiveSessions : [];
    // Advisory styles yield to the user's own list — never report a style pause the
    // engine would not actually apply.
    const styleApplies = this.styleWindowApplies(strategy.style, userBlockedNow);
    const activeStyleAllowed = this.styleAllowedSessions(strategy.style);
    const styleBlockedIds = this.sessionOptions
      .map((o) => o.value)
      .filter((id) => styleApplies && activeStyleAllowed.length > 0 && !activeStyleAllowed.includes(id));
    const styleHit = styleBlockedIds.filter((id) => this.isSessionActiveNow(id));
    if (styleHit.length > 0) {
      const id = styleHit[0];
      return {
        cause: 'style_window',
        sessionLabel: this.sessionWindowsUtc[id]?.label || id,
        resumesAt: this.sessionLocalWindow(id)?.toLabel || '',
      };
    }

    const userBlocked = Array.isArray(strategy.inactiveSessions) ? strategy.inactiveSessions : [];
    const userHit = userBlocked.filter((id) => this.isSessionActiveNow(id));
    if (userHit.length > 0) {
      const id = userHit[0];
      return {
        cause: 'inactive',
        sessionLabel: this.sessionWindowsUtc[id]?.label || id,
        resumesAt: this.sessionLocalWindow(id)?.toLabel || '',
      };
    }
    return null;
  }

  /**
   * Compact "when does this strategy trade?" text for the card.
   * e.g. "Trades: London + New York only (style)" · "Off: Asia · next: 11:00".
   *
   * The style's blocked sessions are listed EXPLICITLY (Asia/Australia for scalping)
   * instead of only naming the allowed ones: the strategy form has per-session
   * checkboxes of its own, so a card saying "Asia, Australia are out" used to be read
   * as "those are ticked in the form" — they are not, and could not be unticked there.
   */
  strategySessionsSummary(strategy: Strategy): string {
    const allowed = this.styleAllowedSessions(strategy.style);
    const styleApplies = this.styleWindowApplies(strategy.style, strategy.inactiveSessions);
    const styleBlocked = this.styleBlockedSessions(strategy.style);
    const userBlocked = Array.isArray(strategy.inactiveSessions) ? strategy.inactiveSessions : [];
    const label = (id: string) => this.sessionWindowsUtc[id]?.label || id;

    // Sessions the user's own list repeats from the style window are NOT the user's
    // choice — they were written there by the old `applyStylePreset()`. Calling them
    // "your checkboxes" is what made the user believe they had blocked Asia/Australia.
    const userOnly = userBlocked.filter((id) => !styleBlocked.includes(id));
    const redundant = userBlocked.filter((id) => styleBlocked.includes(id));

    const parts: string[] = [];
    if (allowed.length > 0 && styleApplies) {
      parts.push(
        `Style (${this.styleLabel(strategy.style)}): ${allowed.map(label).join(' + ')} only` +
          (styleBlocked.length > 0 ? ` — not ${styleBlocked.map(label).join(', ')}` : '')
      );
    } else if (allowed.length > 0) {
      // Advisory style overridden by the user's own choice.
      parts.push(
        `Style (${this.styleLabel(strategy.style)}) suggests ${allowed.map(label).join(' + ')} — ` +
          `overridden by your session choice`
      );
    }
    if (userOnly.length > 0) {
      parts.push(`Your checkboxes: off ${userOnly.map(label).join(', ')}`);
    }
    if (redundant.length > 0 && styleApplies) {
      parts.push(`(leftover from an old preset: ${redundant.map(label).join(', ')} — already covered by the style)`);
    }
    if (parts.length === 0) {
      parts.push('No session restrictions');
    }
    return parts.join(' · ');
  }

  /**
   * Human label for a session id (e.g. 'asia' → 'Asia').
   *
   * Read from the module-level map, NOT from `this`. This is called as `map(sessionLabel)`
   * from the template, which passes the function unbound — with `this.sessionWindowsUtc`
   * the instance is lost and Angular threw
   * "Cannot read properties of undefined (reading 'sessionWindowsUtc')" on every render.
   */
  sessionLabel(id: string): string {
    return SESSION_WINDOWS_UTC[id]?.label || id;
  }

  /** Human label for a trading style id (falls back to the raw id). */
  styleLabel(style?: string | null): string {
    const key = String(style || '').toLowerCase();
    const opt = this.styleOptions?.find((o) => o.value === key);
    if (opt?.label) return opt.label.replace(/\s*\(.*\)$/, '');
    return key ? key.replace(/_/g, ' ') : 'combined';
  }

  /**
   * Label of the currently-active inactive session, or '' if none.
   * Evaluated in the browser's LOCAL timezone (matching the backend, which now reads
   * the session window as the user's local wall clock). Returns e.g. "Asia".
   */
  getActiveInactiveSession(strategy: Strategy): string {
    if (!strategy.inactiveSessions || strategy.inactiveSessions.length === 0) return '';
    const nowUtcMinutes = this.nowUtcMinutes();
    const off = this.zoneOffsetMinutes(this.browserTimeZone);
    for (const id of strategy.inactiveSessions) {
      const s = this.sessionWindowsUtc[id];
      if (!s) continue;
      // Shift the (local) boundaries into UTC minutes and recompute wrapping.
      const from = (((s.from - off) % 1440) + 1440) % 1440;
      const to = (((s.to - off) % 1440) + 1440) % 1440;
      const crosses = from > to;
      const inSession = crosses
        ? nowUtcMinutes >= from || nowUtcMinutes < to
        : nowUtcMinutes >= from && nowUtcMinutes < to;
      if (inSession) return s.label;
    }
    return '';
  }

  /** Paused right now — by the user's ticked-off session OR by the style's session window. */
  isStrategyInactiveBySession(strategy: Strategy): boolean {
    return this.strategyPauseNow(strategy) !== null;
  }

  toggleInactiveSession(sessionId: string, event: any) {
    const checked = event.target.checked;
    // Always assign a NEW array (never mutate) so Angular's change detection sees
    // the change and the parent `*ngFor` re-evaluates the checkbox bindings.
    if (checked) {
      if (!this.strategyFormInactiveSessions.includes(sessionId)) {
        this.strategyFormInactiveSessions = [...this.strategyFormInactiveSessions, sessionId];
      }
    } else {
      this.strategyFormInactiveSessions =
        this.strategyFormInactiveSessions.filter(s => s !== sessionId);
    }
  }

  saveStrategy() {
    const title = this.strategyFormTitle.trim();
    const description = this.strategyFormDesc.trim();
    if (!title) return;

    this.isUploading = true;
    this.uploadError = null;

    const saveWithImage = (imageUrl?: string, imageId?: number) => {
      try {
        if (this.editingStrategy) {
          // Update existing
          const idx = this.plan.strategies.findIndex(s => s.id === this.editingStrategy!.id);
          if (idx !== -1) {
            this.plan.strategies[idx] = {
              ...this.editingStrategy!,
              title,
              description,
              tagIds: this.strategyFormTagIds,
              style: this.strategyFormStyle as any || undefined,
              imageUrl: imageUrl || this.strategyFormImageUrl || undefined,
              imageId: imageId || this.strategyFormImageId || undefined,
              pairs: this.strategyFormPairs.length > 0 ? this.strategyFormPairs : undefined,
              timeframe: this.strategyFormTimeframe,
              zones: this.buildZonesArray(),
              // Clear deprecated fields
              entryZoneMin: undefined,
              entryZoneMax: undefined,
              riskRewardRatio: this.strategyFormRR && this.strategyFormRR > 0 ? this.strategyFormRR : undefined,
              autoUpdateZones: this.strategyFormAutoUpdate || undefined,
              autoTradeEnabled: this.editingStrategy!.autoTradeEnabled || undefined,
              enforceTargetRR: this.strategyFormEnforceRR || undefined,
              trendMode: this.strategyFormTrendMode || 'soft',
              trendFollowingOnly: undefined, // legacy polje — zamenjeno sa trendMode
              requireConfirmationCandle: this.strategyFormConfirmation || undefined,
              avoidRangingMarket: this.strategyFormAvoidRange || undefined,
              inactiveSessions: this.strategyFormInactiveSessions.length > 0 ? this.strategyFormInactiveSessions : undefined,
              // Izlaz iz strategije: zapisujemo SAMO kada je korisnik stvarno izabrao.
              // Ako nije, strategija ne tvrdi ništa i izlaznu politiku bira profil stila
              // (scalping = 100% na 1R, ostali = 50% na 1R + BE).
              partialTpEnabled: this.strategyFormPartialTpTouched ? this.strategyFormPartialTp : undefined,
              partialTpExplicit: this.strategyFormPartialTpTouched || undefined,
            };
          }
        } else {
          // Create new — active by default so AI follows it immediately
          this.plan.strategies.push({
            id: crypto.randomUUID(),
            title,
            description,
            tagIds: this.strategyFormTagIds,
            style: this.strategyFormStyle as any || undefined,
            imageUrl: imageUrl || undefined,
            imageId: imageId || undefined,
            active: true,
            pairs: this.strategyFormPairs.length > 0 ? this.strategyFormPairs : undefined,
            timeframe: this.strategyFormTimeframe,
            zones: this.buildZonesArray(),
            riskRewardRatio: this.strategyFormRR && this.strategyFormRR > 0 ? this.strategyFormRR : undefined,
            autoUpdateZones: this.strategyFormAutoUpdate || undefined,
            autoTradeEnabled: false, // New strategies start without auto-trade
            enforceTargetRR: this.strategyFormEnforceRR || undefined,
            trendMode: this.strategyFormTrendMode || 'soft',
            trendFollowingOnly: undefined, // legacy polje — zamenjeno sa trendMode
            requireConfirmationCandle: this.strategyFormConfirmation || undefined,
            avoidRangingMarket: this.strategyFormAvoidRange || undefined,
            inactiveSessions: this.strategyFormInactiveSessions.length > 0 ? this.strategyFormInactiveSessions : undefined,
            // Isto pravilo kao u update grani iznad: samo eksplicitan izbor se zapisuje.
            partialTpEnabled: this.strategyFormPartialTpTouched ? this.strategyFormPartialTp : undefined,
            partialTpExplicit: this.strategyFormPartialTpTouched || undefined,
          });
        }

        // Recompute the exclusive auto-trade owner after adding/editing a strategy
        // so the toggles reflect the true state (the update path preserves the
        // strategy's existing `autoTradeEnabled`).
        this.checkAutoTradeEnabled();
        this.isUploading = false;
        this.closeStrategyForm();
        this.cdr.detectChanges();
        this.autoSave();
        this.toastService.success(this.editingStrategy ? 'Strategy updated successfully!' : 'Strategy added successfully!');
      } catch (e) {
        console.error('[Discipline] Error saving strategy:', e);
        this.isUploading = false;
        this.uploadError = 'Failed to save strategy. Please try again.';
        this.cdr.detectChanges();
      }
    };

    if (this.strategyFormFile) {
      // Upload the image first
      this.planService.uploadImage(this.strategyFormFile).subscribe({
        next: (uploadRes) => {
          const uploaded = Array.isArray(uploadRes) ? uploadRes[0] : uploadRes;
          // Strapi returns a relative URL like /uploads/file.jpg — convert to absolute
          const baseUrl = this.planService.getStrapiBaseUrl();
          const fullUrl = uploaded.url.startsWith('http') ? uploaded.url : baseUrl + uploaded.url;
          saveWithImage(fullUrl, uploaded.id);
        },
        error: (err) => {
          console.error('[Discipline] Image upload failed:', err);
          this.uploadError = 'Failed to upload image. Please try again.';
          this.isUploading = false;
          this.cdr.detectChanges();
        },
      });
    } else {
      saveWithImage();
    }
  }

  // ============================================================
  // MULTI-ZONE SUPPORT
  // ============================================================
    /**
   * Normalizuje broj unet sa tačkom kao separatorom hiljada.
   * Npr. "64.775" (uneto kao 64,775) → 64775
   *      "1.1050" (uneto kao 1.1050) → 1.1050 (ostaje jer je < 10)
   * 
   * Pravilo: ako string sadrži tačku, i ispred tačke ima 2+ cifre,
   * a iza tačke tačno 3 cifre, to je verovatno separator hiljada.
   * Za forex parove (1.1050) beforeDot.length = 1, pa ostaje decimala.
   */
  private normalizeZoneInput(value: string): number {
    const trimmed = value.trim();
    if (!trimmed) return NaN;
    
    // Proveri da li ima tačku
    const dotIndex = trimmed.indexOf('.');
    if (dotIndex === -1) {
      // Nema tačke — direktan parse
      return parseFloat(trimmed);
    }
    
    // Ako ima tačku, analiziraj format
    const beforeDot = trimmed.substring(0, dotIndex);
    const afterDot = trimmed.substring(dotIndex + 1);
    
    // Uslov za separator hiljada:
    // - Ispred tačke: 2+ cifre (npr. "64" u "64.775")
    // - Iza tačke: tačno 3 cifre (npr. "775" u "64.775")
    // - Samo cifre (bez specijalnih karaktera)
    // Ovo pokriva: 64.775, 123.456, 647.123
    // Ne pokriva: 1.1050 (1 cifra pre), 120.50 (2 cifre posle)
    const isThousandsSeparator = 
      beforeDot.length >= 2 && 
      beforeDot.length <= 9 && 
      afterDot.length === 3 && 
      /^\d+$/.test(beforeDot) && 
      /^\d+$/.test(afterDot);
    
    if (isThousandsSeparator) {
      // Ukloni tačku — "64.775" → "64775"
      return parseFloat(trimmed.replace(/\./g, ''));
    }
    
    // Inače, tretiraj kao decimalu (npr. "1.1050")
    return parseFloat(trimmed);
  }

  private buildZonesArray(): { min: number; max: number }[] | undefined {
    const zones = this.strategyFormZones
      .filter(z => z.min && z.min.trim() !== '' && z.max && z.max.trim() !== '')
      .map(z => ({ min: this.normalizeZoneInput(z.min!), max: this.normalizeZoneInput(z.max!) }))
      .filter(z => !isNaN(z.min) && !isNaN(z.max) && z.min !== z.max);

    return zones.length > 0 ? zones : undefined;
  }
  
  addZone() {
    this.strategyFormZones.push({ min: "", max: "" });
  }

  removeZone(index: number) {
    this.strategyFormZones.splice(index, 1);
  }

  // ============================================================
  // COPY STRATEGY
  // ============================================================
  copyStrategy(index: number) {
    const source = this.plan.strategies[index];
    if (!source) return;

    const copy: Strategy = {
      ...source,
      id: crypto.randomUUID(),
      title: source.title + ' (Copy)',
      active: false,
      // A copy starts inactive, so it must NOT inherit the source's auto-trade
      // flag — that would leave two strategies claiming the exclusive slot.
      autoTradeEnabled: false,
      tagIds: [...source.tagIds],
      pairs: source.pairs ? [...source.pairs] : undefined,
      zones: source.zones ? source.zones.map(z => ({ ...z })) : undefined,
    };

    // Insert right after the original
    this.plan.strategies.splice(index + 1, 0, copy);
    this.checkAutoTradeEnabled();
    this.autoSave();
    this.toastService.success('Strategy copied successfully!');
  }

  toggleStrategyActive(index: number, event: any) {
    const checked = event.target.checked;
    const strategy = this.plan.strategies[index];
    if (!strategy) return;
    strategy.active = checked;

    // Deactivating a strategy must also release the (exclusive) auto-trade slot it
    // was holding. Otherwise the inactive strategy kept `autoTradeEnabled: true`,
    // so every OTHER strategy's auto-trade toggle stayed disabled and auto-trade
    // could only be switched on after DELETING the old strategy.
    if (!checked && strategy.autoTradeEnabled) {
      strategy.autoTradeEnabled = false;
    }

    this.checkAutoTradeEnabled();
    this.cdr.detectChanges();
    this.autoSave();
  }

  deleteStrategy(index: number) {
    const strategy = this.plan.strategies[index];
    if (!strategy) return;

    this.confirmDialog.open({
      title: 'Delete Strategy',
      message: `Are you sure you want to delete "${strategy.title}"? This action cannot be undone.`,
      confirmText: 'Delete',
      cancelText: 'Cancel',
      confirmClass: 'danger',
    });

    // Store the index so we can delete after confirmation
    this.pendingConfirmCallback = () => {
      this.plan.strategies.splice(index, 1);
      this.checkAutoTradeEnabled(); // Refresh after deletion
      this.autoSave();
      this.toastService.success(`Strategy "${strategy.title}" deleted successfully.`);
    };
  }

  onConfirmDelete() {
    if (this.pendingConfirmCallback) {
      this.pendingConfirmCallback();
      this.pendingConfirmCallback = null;
    }
  }

  toggleStrategyTag(tagId: string) {
    const idx = this.strategyFormTagIds.indexOf(tagId);
    if (idx >= 0) {
      this.strategyFormTagIds.splice(idx, 1);
    } else {
      this.strategyFormTagIds.push(tagId);
    }
  }

  // ============================================================
  // PAIR SELECTION ZA STRATEGIJU
  // ============================================================
  addPair() {
    const pair = this.strategyFormPairInput?.trim().toUpperCase() || '';
    if (!pair) return;

    const clean = pair.replace(/\//g, '');
    
    // Check if the pair exists in our available pairs
    // (which come from the user's Settings -> monitored pairs)
    const match = this.availablePairs.find(p => p.replace(/\//g, '') === clean);
    
    if (!match) {
      this.toastService.error(
        `Pair "${pair}" not found in your monitored pairs. Add it in Settings → Trading Settings first.`,
        { position: 'bottom-center', duration: 4000 }
      );
      return;
    }

    if (this.strategyFormPairs.includes(match)) {
      this.toastService.info(`Pair "${match}" is already added.`, { position: 'bottom-center', duration: 2000 });
      return;
    }

    this.strategyFormPairs.push(match);
    this.strategyFormPairInput = '';
    this.toastService.success(`Added "${match}" to strategy.`, { position: 'bottom-center', duration: 2000 });
  }

  removePair(pair: string) {
    const idx = this.strategyFormPairs.indexOf(pair);
    if (idx >= 0) this.strategyFormPairs.splice(idx, 1);
  }

  get filteredAvailablePairs(): string[] {
    return this.availablePairs.filter(p => !this.strategyFormPairs.includes(p));
  }

  /**
   * Učitaj parove koje je korisnik selektovao u Settings strani.
   *
   * A single failed request used to leave `availablePairs` EMPTY for the rest of the
   * session: the dropdown showed nothing, and `addPair()` rejected every pair with
   * "not found in your monitored pairs" — even though the pairs were saved fine. The
   * request is cheap, so retry transient failures and say so in the UI instead of
   * silently presenting an empty list.
   */
  private loadAvailablePairs(attempt = 0) {
    const MAX_ATTEMPTS = 3;
    this.pairsLoadError = '';

    this.aiMonitorService.getSettings().subscribe({
      next: (res) => {
        const pairs = res?.data?.pairs;
        this.availablePairs = Array.isArray(pairs) ? pairs : [];

        // An empty array is a legitimate answer (user has no monitored pairs), so do not
        // retry on it — but DO tell the user where pairs come from, otherwise the empty
        // dropdown looks like a bug in this page.
        if (this.availablePairs.length === 0) {
          this.pairsLoadError =
            'No tracked pairs found. Add pairs in Settings → Trading Settings, then reopen this form.';
        }
        this.cdr.detectChanges();
      },
      error: (err) => {
        if (attempt < MAX_ATTEMPTS - 1) {
          // Backoff: the backend may be restarting (very common during development).
          setTimeout(() => this.loadAvailablePairs(attempt + 1), 400 * (attempt + 1));
          return;
        }
        console.error('[Discipline] Failed to load monitored pairs:', err);
        this.availablePairs = [];
        this.pairsLoadError =
          'Could not load your tracked pairs. Check that the backend is running, then reopen this form.';
        this.cdr.detectChanges();
      },
    });
  }

  // ============================================================
  // AI ANALYSIS
  // ============================================================
  analyzePlan() {
    this.isAnalyzing = true;
    this.analysisResult = null;
    this.showAnalysis = false;

    this.planService.analyze().subscribe({
      next: (result) => {
        this.analysisResult = result;
        this.showAnalysis = true;
        this.isAnalyzing = false;
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('AI analysis failed:', err);
        const errorMsg = err.error?.message || err.message || 'AI API key not configured';
        this.analysisResult = {
          overallAssessment: `AI analysis failed: ${errorMsg}`,
          strengths: [],
          weaknesses: [],
          checklistSuggestions: [],
          strategySuggestions: ['Check your AI API key in Settings'],
          missingElements: [],
          score: 0,
        };
        this.showAnalysis = true;
        this.isAnalyzing = false;
        this.cdr.detectChanges();
      },
    });
  }

  closeAnalysis() {
    this.showAnalysis = false;
    this.analysisResult = null;
  }

  /** Get the names of tags for a strategy (for display) */
  getTagNamesForStrategy(strategy: Strategy): string[] {
    return strategy.tagIds
      .map(id => this.plan.tags.find(t => t.id === id))
      .filter(Boolean)
      .map(t => t!.name);
  }

  /** Get zones for a strategy (handling backward compat with old entryZoneMin/Max) */
  getZonesForStrategy(strategy: Strategy): { min: number; max: number }[] {
    if (strategy.zones && strategy.zones.length > 0) {
      return strategy.zones;
    }
    // Backward compatibility: old format with single entryZoneMin/entryZoneMax
    if (strategy.entryZoneMin !== undefined && strategy.entryZoneMax !== undefined) {
      return [{ min: strategy.entryZoneMin, max: strategy.entryZoneMax }];
    }
    return [];
  }

  /** Check if plan has enough data for meaningful analysis */
  get canAnalyze(): boolean {
    return this.plan.checklistItems.length > 0 || this.plan.strategies.length > 0;
  }

  /** Check if there are any active strategies with zones to validate */
  get canValidateZones(): boolean {
    return this.plan.strategies.some(
      s => s.active !== false && this.getZonesForStrategy(s).length > 0
    );
  }

  // ============================================================
  // ZONE VALIDATION (Phase 0)
  // ============================================================

  /** Trigger AI zone validation for all strategies (or a specific one) */
  triggerZoneValidation(strategyId?: string) {
    this.isValidatingZones = true;

    this.planService.validateZones(strategyId).subscribe({
      next: (response) => {
        this.isValidatingZones = false;
        if (response.ok) {
          // Update the strategies in the local plan with the validated data from backend
          if (response.data?.strategies) {
            for (const updated of response.data.strategies) {
              const idx = this.plan.strategies.findIndex(s => s.id === updated.id);
              if (idx !== -1) {
                this.plan.strategies[idx] = {
                  ...this.plan.strategies[idx],
                  ...updated,
                };
              }
            }
          }

          // Ako je validacija još uvek u procesu (timeout na backendu), prikaži info umesto success
          if (response.message?.includes('still processing') || response.message?.includes('⏳')) {
            this.toastService.info(
              response.message || 'Validation is still processing. Please refresh the page in a moment.',
              { position: 'bottom-center', duration: 8000 }
            );
          } else {
            this.toastService.success(
              response.message || 'Zone validation completed successfully!',
              { position: 'bottom-center', duration: 5000 }
            );
          }
          this.cdr.detectChanges();
        } else {
          this.toastService.error('Validation returned an unexpected response.', { position: 'bottom-center', duration: 5000 });
        }
      },
      error: (err) => {
        this.isValidatingZones = false;
        console.error('[Discipline] Zone validation failed:', err);
        // Strapi wraps errors in { error: { message: '...' } } format
        // Angular HttpErrorResponse stores response body in err.error
        const errorMsg =
          err.error?.error?.message ||   // Strapi format: { error: { message } }
          err.error?.message ||           // Some direct error format
          err.message ||                  // Generic HTTP error
          'Zone validation failed';
        
        // Ako je poruka o čekanju (1h cooldown), prikaži kao info, ne error
        if (errorMsg.includes('Please wait') || errorMsg.includes('validated recently')) {
          this.toastService.info(errorMsg, { position: 'bottom-center', duration: 6000 });
        } else {
          this.toastService.error(errorMsg, { position: 'bottom-center', duration: 5000 });
        }
        this.cdr.detectChanges();
      },
    });
  }

  /** Get the AI analysis for a strategy */
  getAiAnalysis(strategy: Strategy): AiZoneAnalysis | undefined {
    return strategy.aiZoneAnalysis;
  }

  /** Get AI rating for a specific zone index within a strategy */
  getAiRatingForZone(strategy: Strategy, zoneIndex: number): 'A' | 'B' | 'C' | undefined {
    const analysis = strategy.aiZoneAnalysis;
    if (!analysis?.zones || zoneIndex >= analysis.zones.length) return undefined;
    return analysis.zones[zoneIndex].rating;
  }

  /** Get color for score display */
  getScoreColor(score: number): string {
    if (score >= 70) return 'var(--green)';
    if (score >= 40) return 'var(--accent)';
    return 'var(--red)';
  }

  /** Get color for rating badge */
  getRatingColor(rating: 'A' | 'B' | 'C'): string {
    switch (rating) {
      case 'A': return '#22c55e';
      case 'B': return '#f59e0b';
      case 'C': return '#ef4444';
    }
  }

  /** Open the zone analysis detail modal for a strategy */
  openZoneDetail(strategy: Strategy) {
    this.selectedStrategyForDetail = strategy;
    this.showZoneDetail = true;
  }

  /** Close the zone analysis detail modal */
  closeZoneDetail() {
    this.showZoneDetail = false;
    this.selectedStrategyForDetail = null;
    this.selectedZoneIndex = -1;
  }

  /** Apply a suggested zone update from the LLM to a strategy */
  applyZoneSuggestion(strategy: Strategy, zoneIndex: number, suggestion: ZoneAnalysisItem) {
    if (!suggestion.suggestedMin && !suggestion.suggestedMax) {
      this.toastService.info('No suggestion available for this zone.', { position: 'bottom-center' });
      return;
    }

    // Validacija: zona mora imati opseg (min !== max)
    if (suggestion.suggestedMin !== undefined && suggestion.suggestedMax !== undefined && suggestion.suggestedMin === suggestion.suggestedMax) {
      this.toastService.error('Invalid suggestion: min and max must be different values.', { position: 'bottom-center' });
      return;
    }

    const zones = this.getZonesForStrategy(strategy);
    if (zoneIndex >= zones.length) {
      this.toastService.error('Could not find the zone to update.', { position: 'bottom-center' });
      return;
    }

    // Update the zone
    if (suggestion.suggestedMin !== undefined) zones[zoneIndex].min = suggestion.suggestedMin;
    if (suggestion.suggestedMax !== undefined) zones[zoneIndex].max = suggestion.suggestedMax;

    // Update in plan
    const stratIdx = this.plan.strategies.findIndex(s => s.id === strategy.id);
    if (stratIdx !== -1) {
      this.plan.strategies[stratIdx].zones = [...zones];
      this.cdr.detectChanges();
      this.autoSave();
      this.toastService.success(`Zone ${zoneIndex + 1} updated with suggested values.`, { position: 'bottom-center' });
    } else {
      this.toastService.error('Could not save zone update. Strategy not found in plan.', { position: 'bottom-center' });
    }

    // Close the detail modal
    this.closeZoneDetail();
  }

  /** Format a timestamp for display */
  formatLastAnalyzed(ts: number): string {
    if (!ts) return 'Never';
    const diff = Date.now() - ts;
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return `${mins} min ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
  }
}

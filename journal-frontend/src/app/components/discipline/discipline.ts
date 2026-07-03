import { Component, OnInit, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { Navbar } from '../navbar/navbar';
import { TradingPlanService, TradingPlan, CheckListItem, Tag, Strategy, PlanAnalysis } from '../../core/services/trading-plan.service';
import { AiMonitorService } from '../../core/services/ai-monitor.service';

@Component({
  selector: 'app-discipline',
  standalone: true,
  imports: [CommonModule, RouterModule, Navbar, FormsModule],
  templateUrl: './discipline.html',
  styleUrl: './discipline.scss',
})
export class Discipline implements OnInit {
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

  // Entry zone fields (opciono — ako su prazni, strategija je samo opisna)
  strategyFormEntryZoneMin: number | null = null;
  strategyFormEntryZoneMax: number | null = null;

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
  strategyFormPairInput: string = '';

  // Upload state
  isUploading: boolean = false;
  uploadError: string | null = null;
  uploadMaxSize: number = 2 * 1024 * 1024; // 2MB

  // Save state
  isSaving: boolean = false;
  saveMessage: string = '';
  saveMessageType: 'success' | 'error' = 'success';

  // AI Analysis
  isAnalyzing: boolean = false;
  analysisResult: PlanAnalysis | null = null;
  showAnalysis: boolean = false;

  constructor(
    private planService: TradingPlanService,
    private aiMonitorService: AiMonitorService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    this.loadPlan();
  }

  // ============================================================
  // DATA LOADING
  // ============================================================
  private loadPlan() {
    this.planService.getMine().subscribe({
      next: (plan) => {
        this.plan = plan;
        this.cdr.detectChanges();
      },
      error: (err) => {
        console.error('[Discipline] Failed to load trading plan:', err);
        alert('Failed to load trading plan. Check console for details.');
      },
    });
  }

  private showSaveMessage(msg: string, type: 'success' | 'error' = 'success') {
    this.saveMessage = msg;
    this.saveMessageType = type;
    setTimeout(() => {
      this.saveMessage = '';
    }, 3000);
  }

  private autoSave() {
    // Use setTimeout to avoid ExpressionChangedAfterItHasBeenCheckedError
    // by deferring state changes outside of Angular's current change detection cycle
    setTimeout(() => {
      this.isSaving = true;
      this.planService.saveMine({
        checklistItems: this.plan.checklistItems,
        tags: this.plan.tags,
        strategies: this.plan.strategies,
      }).subscribe({
        next: (res) => {
          this.isSaving = false;
        },
        error: (err) => {
          console.error('[Discipline] Auto-save failed:', err);
          this.isSaving = false;
          alert('Auto-save failed. Check console for details.');
        },
      });
    });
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
      this.showSaveMessage('Tag already exists', 'error');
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
    this.strategyFormEntryZoneMin = null;
    this.strategyFormEntryZoneMax = null;
    this.strategyFormRR = null;
    this.strategyFormTimeframe = '15m';
    this.strategyFormPairs = [];
    this.strategyFormPairInput = '';
    this.uploadError = null;
    this.showStrategyForm = true;
    this.loadAvailablePairs();
  }

  openEditStrategyForm(strategy: Strategy) {
    this.editingStrategy = strategy;
    this.strategyFormTitle = strategy.title;
    this.strategyFormDesc = strategy.description;
    this.strategyFormTagIds = [...strategy.tagIds];
    this.strategyFormFile = null;
    this.strategyFormImagePreview = null;
    this.strategyFormImageUrl = strategy.imageUrl || null;
    this.strategyFormImageId = strategy.imageId || null;
    this.strategyFormEntryZoneMin = strategy.entryZoneMin ?? null;
    this.strategyFormEntryZoneMax = strategy.entryZoneMax ?? null;
    this.strategyFormRR = strategy.riskRewardRatio ?? null;
    this.strategyFormPairs = strategy.pairs ? [...strategy.pairs] : [];
    this.strategyFormTimeframe = strategy.timeframe || '15m';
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
    this.strategyFormEntryZoneMin = null;
    this.strategyFormEntryZoneMax = null;
    this.strategyFormRR = null;
    this.strategyFormTimeframe = '15m';
    this.strategyFormPairs = [];
    this.strategyFormPairInput = '';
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
              imageUrl: imageUrl || this.strategyFormImageUrl || undefined,
              imageId: imageId || this.strategyFormImageId || undefined,
              pairs: this.strategyFormPairs.length > 0 ? this.strategyFormPairs : undefined,
              timeframe: this.strategyFormTimeframe,
              entryZoneMin: this.strategyFormEntryZoneMin ?? undefined,
              entryZoneMax: this.strategyFormEntryZoneMax ?? undefined,
              riskRewardRatio: this.strategyFormRR && this.strategyFormRR > 0 ? this.strategyFormRR : undefined,
            };
          }
        } else {
          // Create new — active by default so AI follows it immediately
          this.plan.strategies.push({
            id: crypto.randomUUID(),
            title,
            description,
            tagIds: this.strategyFormTagIds,
            imageUrl: imageUrl || undefined,
            imageId: imageId || undefined,
            active: true,
            pairs: this.strategyFormPairs.length > 0 ? this.strategyFormPairs : undefined,
            timeframe: this.strategyFormTimeframe,
            entryZoneMin: this.strategyFormEntryZoneMin ?? undefined,
            entryZoneMax: this.strategyFormEntryZoneMax ?? undefined,
            riskRewardRatio: this.strategyFormRR && this.strategyFormRR > 0 ? this.strategyFormRR : undefined,
          });
        }

        this.isUploading = false;
        this.closeStrategyForm();
        this.cdr.detectChanges();
        this.autoSave();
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

  toggleStrategyActive(index: number, event: any) {
    const checked = event.target.checked;
    this.plan.strategies[index].active = checked;
    this.autoSave();
  }

  deleteStrategy(index: number) {
    if (confirm('Delete this strategy?')) {
      this.plan.strategies.splice(index, 1);
      this.autoSave();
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
    const pair = this.strategyFormPairInput.trim().toUpperCase();
    const clean = pair.replace(/\//g, '');
    if (!pair || !this.availablePairs.some(p => p.replace(/\//g, '') === clean)) return;

    const normalized = this.availablePairs.find(p => p.replace(/\//g, '') === clean);
    if (!normalized || this.strategyFormPairs.includes(normalized)) return;

    this.strategyFormPairs.push(normalized);
    this.strategyFormPairInput = '';
  }

  removePair(pair: string) {
    const idx = this.strategyFormPairs.indexOf(pair);
    if (idx >= 0) this.strategyFormPairs.splice(idx, 1);
  }

  get filteredAvailablePairs(): string[] {
    return this.availablePairs.filter(p => !this.strategyFormPairs.includes(p));
  }

  /** Učitaj parove koje je korisnik selektovao u Settings strani */
  private loadAvailablePairs() {
    this.aiMonitorService.getSettings().subscribe({
      next: (res) => {
        this.availablePairs = res.data.pairs || [];
      },
      error: () => {
        this.availablePairs = [];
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
        this.analysisResult = {
          overallAssessment: 'AI analysis failed. Please make sure the AI API key is configured.',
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

  /** Check if plan has enough data for meaningful analysis */
  get canAnalyze(): boolean {
    return this.plan.checklistItems.length > 0 || this.plan.strategies.length > 0;
  }
}

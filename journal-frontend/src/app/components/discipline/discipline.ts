import { Component, OnInit, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { Navbar } from '../navbar/navbar';
import { TradingPlanService, TradingPlan, CheckListItem, Tag, Strategy, PlanAnalysis } from '../../core/services/trading-plan.service';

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
    this.uploadError = null;
    this.showStrategyForm = true;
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
    this.uploadError = null;
    this.showStrategyForm = true;
  }

  closeStrategyForm() {
    this.showStrategyForm = false;
    this.editingStrategy = null;
    this.strategyFormFile = null;
    this.strategyFormImagePreview = null;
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

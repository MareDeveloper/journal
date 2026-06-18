import { Injectable, Renderer2, RendererFactory2 } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

export type ThemeMode = 'light' | 'dark' | 'system';

@Injectable({
  providedIn: 'root'
})
export class ThemeService {
  private readonly STORAGE_KEY = 'journal_theme_mode';
  private themeModeSubject = new BehaviorSubject<ThemeMode>(this.loadThemeMode());
  themeMode$ = this.themeModeSubject.asObservable();

  private mediaQuery: MediaQueryList;
  private renderer: Renderer2;

  constructor(rendererFactory: RendererFactory2) {
    this.renderer = rendererFactory.createRenderer(null, null);
    this.mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    this.mediaQuery.addEventListener('change', () => this.applyTheme());

    // Apply the theme on initialization
    this.applyTheme();
  }

  get currentMode(): ThemeMode {
    return this.themeModeSubject.value;
  }

  /** Returns true if the effective theme is dark (public) */
  isDark(): boolean {
    return this.isDarkMode();
  }

  setThemeMode(mode: ThemeMode): void {
    this.themeModeSubject.next(mode);
    localStorage.setItem(this.STORAGE_KEY, mode);
    this.applyTheme();
  }

  /** Returns true if the effective theme is dark */
  private isDarkMode(): boolean {
    const mode = this.themeModeSubject.value;
    if (mode === 'system') {
      return this.mediaQuery.matches;
    }
    return mode === 'dark';
  }

  /** Applies (or removes) the 'dark' class on the document element */
  private applyTheme(): void {
    const isDark = this.isDarkMode();
    console.log('[ThemeService] applyTheme: isDark=' + isDark, 'mode=' + this.themeModeSubject.value);
    const root = document.documentElement;
    if (isDark) {
      this.renderer.addClass(root, 'dark-theme');
      // Also set variables directly
      root.style.setProperty('--bg-primary', '#0f172a');
      root.style.setProperty('--bg-card', '#1e293b');
      root.style.setProperty('--bg-sidebar', '#1e293b');
      root.style.setProperty('--text-primary', '#f1f5f9');
      root.style.setProperty('--text-secondary', '#94a3b8');
      root.style.setProperty('--border-color', '#334155');
      root.style.setProperty('--accent', '#818cf8');
      root.style.setProperty('--accent-hover', '#6366f1');
      root.style.setProperty('--accent-light', '#1e1b4b');
      root.style.setProperty('--green', '#34d399');
      root.style.setProperty('--green-light', '#064e3b');
      root.style.setProperty('--red', '#f87171');
      root.style.setProperty('--red-light', '#7f1d1d');
      root.style.setProperty('--header-bg', '#1e293b');
      root.style.setProperty('--hover-bg', '#334155');
      root.style.setProperty('--input-bg', '#0f172a');
      root.style.setProperty('--shadow-sm', '0 1px 2px rgba(0, 0, 0, 0.3)');
      root.style.setProperty('--shadow-md', '0 4px 12px rgba(0, 0, 0, 0.3)');
    } else {
      this.renderer.removeClass(root, 'dark-theme');
      // Reset to light variables
      root.style.setProperty('--bg-primary', '#f9fafb');
      root.style.setProperty('--bg-card', '#ffffff');
      root.style.setProperty('--bg-sidebar', '#ffffff');
      root.style.setProperty('--text-primary', '#1f2937');
      root.style.setProperty('--text-secondary', '#6b7280');
      root.style.setProperty('--border-color', '#e5e7eb');
      root.style.setProperty('--accent', '#4f46e5');
      root.style.setProperty('--accent-hover', '#4338ca');
      root.style.setProperty('--accent-light', '#eef2ff');
      root.style.setProperty('--green', '#10b981');
      root.style.setProperty('--green-light', '#dcfce7');
      root.style.setProperty('--red', '#ef4444');
      root.style.setProperty('--red-light', '#fee2e2');
      root.style.setProperty('--header-bg', '#ffffff');
      root.style.setProperty('--hover-bg', '#f3f4f6');
      root.style.setProperty('--input-bg', '#f9fafb');
      root.style.setProperty('--shadow-sm', '0 1px 2px rgba(0, 0, 0, 0.05)');
      root.style.setProperty('--shadow-md', '0 4px 12px rgba(0, 0, 0, 0.05)');
    }
  }

  private loadThemeMode(): ThemeMode {
    const stored = localStorage.getItem(this.STORAGE_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      return stored;
    }
    // Default: follow system
    return 'system';
  }
}

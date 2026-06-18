import { Component, OnInit, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { Navbar } from '../navbar/navbar';
import { AuthService } from '../../core/services/auth.service';
import { ThemeService, ThemeMode } from '../../core/services/theme.service';

@Component({
  selector: 'app-settings',
  imports: [CommonModule, RouterModule, Navbar, FormsModule],
  templateUrl: './settings.html',
  styleUrl: './settings.scss',
  standalone: true
})
export class Settings implements OnInit {
  user: any = {};
  activeSection: string = 'profile';
  
  // Super admin check
  isSuperAdmin: boolean = false;

  // Broker Settings
  trading_provider: string = 'None';
  api_key: string = '';
  api_identifier: string = '';
  api_password: string = '';
  account_type: string = 'all';

  // AI Settings
  ai_provider: string = 'gemini';
  ai_api_key: string = '';
  /** Whether user has an API key stored (backend returns hasApiKey) */
  hasAiApiKey: boolean = false;
  /** Static placeholder - no getter to avoid ExpressionChangedAfterItHasBeenCheckedError */
  aiApiKeyPlaceholder: string = 'Enter your Gemini or DeepSeek API Key';

  saveStatus: string = '';

  // Theme
  themeMode: ThemeMode = 'system';
  isDarkModeNow: boolean = false;

  constructor(
    private authService: AuthService,
    private themeService: ThemeService,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {
    this.isSuperAdmin = this.authService.isSuperAdmin();
    this.loadUserProfile();
    this.themeMode = this.themeService.currentMode;
    this.updateIsDark();
  }

  setTheme(mode: ThemeMode) {
    this.themeMode = mode;
    this.themeService.setThemeMode(mode);
    this.updateIsDark();
  }

  toggleDarkMode() {
    if (this.themeMode === 'system') return;
    const newMode: ThemeMode = this.themeMode === 'dark' ? 'light' : 'dark';
    this.setTheme(newMode);
  }

  private updateIsDark() {
    this.isDarkModeNow = this.themeService.isDark();
  }

  loadUserProfile() {
    this.authService.getCurrentUser().subscribe({
      next: (user) => {
        this.user = user;
        this.trading_provider = user.trading_provider || 'None';
        this.account_type = user.account_type || 'all';
        this.ai_provider = user.ai_provider || 'gemini';
        this.hasAiApiKey = user.hasApiKey || false;
        
        // Fetch AI config to check role and API key status
        this.authService.getAiConfig().subscribe({
          next: (config) => {
            // Update super admin flag from ai-config response
            this.isSuperAdmin = this.authService.isSuperAdmin();
            this.hasAiApiKey = config.hasApiKey;
            this.ai_provider = config.provider || this.ai_provider;
            // Update placeholder to show if key is already stored
            this.aiApiKeyPlaceholder = config.hasApiKey 
              ? 'API key saved (enter new value to change)'
              : 'Enter your Gemini or DeepSeek API Key';
          },
          error: () => {
            // Silent fail - use defaults
          }
        });
      },
      error: (err) => console.error('Failed to load user profile', err)
    });
  }

  setSection(section: string) {
    // Only allow AI section if user is super admin
    if (section === 'ai' && !this.isSuperAdmin) {
      return;
    }
    this.activeSection = section;
  }

  saveChanges() {
    this.saveStatus = 'saving';
    this.cdr.detectChanges();
    console.log('[Settings] saveChanges called');

    const updateData: any = {
      trading_provider: this.trading_provider,
      account_type: this.account_type,
      ai_provider: this.ai_provider
    };

    // Only send if not empty (to avoid overwriting with empty string)
    if (this.api_key) updateData.api_key = this.api_key;
    if (this.api_identifier) updateData.api_identifier = this.api_identifier;
    if (this.api_password) updateData.api_password = this.api_password;
    if (this.ai_api_key) updateData.ai_api_key = this.ai_api_key;

    console.log('[Settings] Sending updateProfile with data:', JSON.stringify(updateData));

    this.authService.updateProfile(updateData).subscribe({
      next: (response: any) => {
        console.log('[Settings] updateProfile success:', JSON.stringify(response));
        this.saveStatus = 'success';
        
        // Update hasApiKey if we sent an API key
        if (this.ai_api_key) {
          this.hasAiApiKey = true;
          this.ai_api_key = ''; // Clear only if we sent it (safe to do here)
        }
        this.api_key = '';
        this.api_identifier = '';
        this.api_password = '';
        
        // Update local values for dropdowns
        this.user.trading_provider = this.trading_provider;
        this.user.account_type = this.account_type;
        this.user.ai_provider = this.ai_provider;

        // Update placeholder to show key is stored
        this.aiApiKeyPlaceholder = 'API key saved (enter new value to change)';
        
        // Use setTimeout for status message only (not for data changes)
        setTimeout(() => {
          this.saveStatus = '';
          this.cdr.detectChanges();
        }, 3000);
      },
      error: (err: any) => {
        console.error('[Settings] Failed to update profile:', err);
        this.saveStatus = 'error';
        this.cdr.detectChanges();
        setTimeout(() => {
          this.saveStatus = '';
          this.cdr.detectChanges();
        }, 3000);
      }
    });
  }
}


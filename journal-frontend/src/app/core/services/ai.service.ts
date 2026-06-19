import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../environments/environment';

export type AiProvider = 'gemini' | 'deepseek';

export interface AiConfig {
  provider: AiProvider;
  apiKey: string;
}

/**
 * AI Service — proxies ALL LLM calls through the backend.
 *
 * SECURITY: The AI API key NEVER leaves the server.
 * All calls go to POST /api/agent/llm which runs on the server
 * and uses the user's configured AI provider + API key.
 */
@Injectable({
  providedIn: 'root',
})
export class AiService {
  private apiUrl = environment.apiUrl;

  // Default config in memory (provider only — apiKey stays server-side)
  private config: AiConfig = {
    provider: 'gemini',
    apiKey: '',
  };

  constructor(private http: HttpClient) {}

  /** Sets the AI provider config (provider only, API key stays on server) */
  setConfig(config: AiConfig) {
    this.config.provider = config.provider;
  }

  /** Returns the current AI configuration */
  getConfig(): AiConfig {
    return { ...this.config };
  }

  /**
   * Calls the AI model via the backend proxy.
   * The backend handles the actual API call with the user's configured
   * AI provider and API key — the key NEVER reaches the browser.
   */
  analyze(promptText: string, systemPrompt?: string): Observable<string> {
    return this.http.post<{ content: string }>(`${this.apiUrl}/agent/llm`, {
      systemPrompt: systemPrompt || '',
      userPrompt: promptText,
    }).pipe(
      map(response => response.content)
    );
  }
}


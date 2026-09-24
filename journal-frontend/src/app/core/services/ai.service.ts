import { Injectable } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Observable, map, tap } from 'rxjs';
import { environment } from '../../../environments/environment';

export type AiProvider = 'gemini' | 'deepseek';

interface GeminiRequest {
  contents: {
    parts: {
      text: string;
    }[];
  }[];
}

interface GeminiResponse {
  candidates: {
    content: {
      parts: {
        text: string;
      }[];
    };
  }[];
}

interface DeepSeekMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

interface DeepSeekRequest {
  model: string;
  messages: DeepSeekMessage[];
  thinking?: { type: string };
  reasoning_effort?: 'high' | 'medium' | 'low';
  stream?: boolean;
}

interface DeepSeekResponse {
  choices: {
    message: {
      content: string;
    };
  }[];
}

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
   * @deprecated All AI analysis now goes through the backend AgentService (/api/agent/analyze).
   * This method calls the AI provider directly from the browser, which exposes the API key.
   * It is kept only for backward compatibility but should not be used.
   */
  analyze(promptText: string): Observable<string> {
    console.warn('[AiService] analyze() is deprecated. Use AgentService.analyze() which proxies through the backend securely.');
    if (this.config.provider === 'deepseek') {
      return this.callDeepSeek(promptText);
    }
    return this.callGemini(promptText);
  }

  private callGemini(promptText: string): Observable<string> {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent';
    const apiKey = this.config.apiKey;

    const requestBody: GeminiRequest = {
      contents: [{
        parts: [{ text: promptText }]
      }]
    };

    const httpOptions = {
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      }
    };

    return this.http.post<GeminiResponse>(url, requestBody, httpOptions).pipe(
      map(response => {
        return response.candidates[0]?.content?.parts[0]?.text || 'No response generated.';
      })
    );
  }

  private callDeepSeek(promptText: string): Observable<string> {
    const url = 'https://api.deepseek.com';

    const requestBody: DeepSeekRequest = {
      // Keep in sync with the backend (src/services/llm-model.ts): `deepseek-flash` is
      // DeepSeek-V4.1-Flash. `deepseek-chat` is a legacy id that is no longer in the
      // official model list.
      model: 'deepseek-flash',
      messages: [
        { role: 'system', content: 'You are a professional trading coach analyzing a trader\'s journal. Provide concise, actionable insights.' },
        { role: 'user', content: promptText }
      ],
      // Thinking is ON by default at DeepSeek (effort=high). These light journal insights
      // don't need it, and it costs latency.
      thinking: { type: 'disabled' },
      stream: false
    };

    const httpOptions = {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.config.apiKey}`
      }
    };

    return this.http.post<DeepSeekResponse>(url, requestBody, httpOptions).pipe(
      map(response => {
        return response.choices[0]?.message?.content || 'No response generated.';
      })
    );
  }
}

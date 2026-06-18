import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { AiService } from './ai.service';

/**
 * @deprecated Koristite AiService.analyze() umesto ovoga.
 * Ovaj servis je zadrzan samo radi kompatibilnosti sa postojecom logikom.
 */
@Injectable({
  providedIn: 'root',
})
export class GeminiService {
  constructor(private aiService: AiService) {}

  callGemini(promptText: string, apiKey: string): Observable<string> {
    this.aiService.setConfig({ provider: 'gemini', apiKey });
    return this.aiService.analyze(promptText);
  }
}
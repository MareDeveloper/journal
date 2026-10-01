import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface AnalysisIntent {
  type: 'market_analysis' | 'setup_evaluation' | 'risk_assessment' | 'discipline_review' | 'performance_report' | 'help' | 'day_trading';
  pair: string | null;
  /** All instruments named in the message (superset of `pair`) — enables multi-instrument analysis. */
  pairs?: string[];
  timeframe: string | null;
  userThesis: string;
  trading_style?: 'swing' | 'day_trading';
}

export interface AgentRequestPayload {
  userId: string;
  message: string;
  intent: AnalysisIntent;
  context: {
    accountBalance?: number;
    recentTradesSummary: string;
    disciplineScore: number;
    dailyTradeCount: number;
    dailyMaxTrades: number;
  };
}

export interface SetupEvaluation {
  type: string;
  pair: string;
  timeframe: string;
  direction?: 'BUY' | 'SELL' | 'NEUTRAL';
  status: 'approved' | 'rejected' | 'pending';
  confidence: number;
  reasoning: string;
  riskLevel?: 'low' | 'medium' | 'high';
  entryZone?: string;
  stopLoss?: string;
  takeProfit?: string;
  rMultiple?: number;
  // Nova polja koja dolaze iz backend kalkulacije
  suggestedSize?: number;
  riskAmount?: number;
  riskPercentOfAccount?: number;
  /** True when this setup evaluation came from a notification bell alert (not from mentor chat) */
  fromAlert?: boolean;
}

export interface AgentResponse {
  analysis: string;
  setupValidity?: 'Approved' | 'Rejected' | 'Needs Adjustment' | null;
  calculatedRiskPercentage?: number | null;
  technicalSummary?: string | null;
  mentorFeedback?: string | null;
  actionItems?: string[];
  setupData?: SetupEvaluation | null;
}

export interface MarketSnapshot {
  pair: string;
  price: number;
  change: number;
  changePercent: number;
  trend: 'bullish' | 'bearish' | 'neutral';
  signal: 'buy' | 'sell' | 'wait';
  status?: 'open' | 'closed';
  locked?: boolean;
}

export interface ChatMessage {
  role: 'user' | 'mentor';
  text: string;
}

export interface ChatHistoryResponse {
  data: {
    messages: ChatMessage[];
    setups: SetupEvaluation[];
  };
}

@Injectable({
  providedIn: 'root',
})
export class AgentService {
  private apiUrl = environment.apiUrl;

  constructor(private http: HttpClient) {}

  /**
   * Send a request to the AI Trading Mentor agent
   * The backend will fetch live Capital.com data + call the LLM
   */
  analyze(payload: AgentRequestPayload): Observable<AgentResponse> {
    return this.http.post<AgentResponse>(`${this.apiUrl}/agent/analyze`, payload);
  }

  /**
   * Fetch live market overview snapshots from Capital.com
   */
  getMarketOverview(): Observable<{ data: MarketSnapshot[] }> {
    return this.http.get<{ data: MarketSnapshot[] }>(`${this.apiUrl}/agent/market-overview`);
  }

  /**
   * Load saved chat history and setup evaluations from Strapi DB
   */
  getChatHistory(): Observable<ChatHistoryResponse> {
    return this.http.get<ChatHistoryResponse>(`${this.apiUrl}/agent/chat-history`);
  }

  /**
   * Save chat messages and setup evaluations to Strapi DB
   */
  saveChatData(data: { messages: ChatMessage[]; setups: SetupEvaluation[]; tradingStyle?: string }): Observable<{ message: string }> {
    return this.http.post<{ message: string }>(`${this.apiUrl}/agent/save-chat`, data);
  }

  /**
   * Clear the Capital.com auth cache (call after updating credentials)
   */
  clearAuthCache(): Observable<{ message: string }> {
    return this.http.post<{ message: string }>(`${this.apiUrl}/agent/clear-cache`, {});
  }

  /**
   * Clear all setup evaluations from the database
   */
  clearSetups(): Observable<{ message: string }> {
    return this.http.delete<{ message: string }>(`${this.apiUrl}/agent/setups`);
  }

  // ============================================================
  // AI REASONING LOGS
  // ============================================================

  /**
   * Load saved AI reasoning logs
   */
  getAiReasoningHistory(): Observable<{ data: any[] }> {
    return this.http.get<{ data: any[] }>(`${this.apiUrl}/agent/ai-reasoning`);
  }

  /**
   * Save AI reasoning logs
   */
  saveAiReasoning(logs: any[]): Observable<{ message: string }> {
    return this.http.post<{ message: string }>(`${this.apiUrl}/agent/ai-reasoning/save`, { logs });
  }

  /**
   * Clear all AI reasoning logs
   */
  clearAiReasoning(): Observable<{ message: string }> {
    return this.http.delete<{ message: string }>(`${this.apiUrl}/agent/ai-reasoning`);
  }
}

export interface Trade {
  id: number;
  documentId?: string;
  [key: string]: any; // Allow direct property access
  external_id: string;
  entry_price: number;
  exit_price: number;
  stop_loss?: number;
  take_profit?: number;
  lot_size: number;
  entry_time: string;
  exit_time: string;
  close_reason: string;
  instrument_name: string;
  profit_loss: number;
  pre_trade_emotion: string;
  post_trade_emotion: string;
  currency: string;
  direction: string;
  lessons_learned?: string;
  mistakes?: string;
  ai_review?: string; // Added for AI generated review
  createdAt: string;
  updatedAt: string;
  publishedAt: string;
  screenshots?: any[] | any;
  status_type: string;
  trades?: {documentId: string; id: number; name: string; [key: string]: any }[];
}

export interface TradeResponse {
  data: Trade[];
  meta: {
    pagination: {
      page: number;
      pageSize: number;
      pageCount: number;
      total: number;
    };
  };
}

/** Which rule a chat message can turn into. */
export type ChatRuleScope = 'setup' | 'pair_direction' | 'pair';

/** One turn in the per-trade AI conversation. */
export interface TradeChatMessage {
  role: 'user' | 'assistant';
  content: string;
  at: string;
  /** Set on a USER turn when it read like "don't do this again". */
  ruleSuggestion?: ChatRuleScope;
}

/** A rule the chat offers ("Activate rule") under the AI's reply. */
export interface ChatRuleSuggestion {
  scope: ChatRuleScope;
  severity: 'block' | 'warning';
  title: string;
  /** What the rule will actually stop, in the trader's own terms. */
  description: string;
  /** 'Blocks' / 'Warns about' — the verb shown on the card. */
  label: string;
  /** The rule cannot be built from this trade (missing context). */
  unavailable?: boolean;
  unavailableReason?: string;
}

/** Response shape of GET/POST /trades/:id/chat. */
export interface TradeChatThread {
  messages: TradeChatMessage[];
  /** Present only on POST: the assistant's reply for this turn (null when it failed). */
  reply?: string | null;
  /** Present only on POST: a human-readable reason when no reply was produced. */
  error?: string;
  /** The stored review text (GET only). */
  review?: string | null;
  /** Who approved the trade / which model wrote the review (GET only). */
  reviewContext?: {
    approvedBy?: string;
    reviewedBy?: string;
    model?: string;
    reviewedAt?: string;
    hasApprovingThesis?: boolean;
  } | null;
  /** Compact summary of the approving AI's thesis (GET only). */
  approvingThesis?: {
    approvedBy?: string;
    confidence?: number | null;
    reasoning?: string | null;
    strategy?: string | null;
    capturedAt?: string | null;
  } | null;
  /**
   * Who opened this trade, for the UI: 'engine' (the bot executed it) or 'manual'
   * (the trader opened it by hand). Absent/null = unknown origin.
   */
  provenance?: 'engine' | 'manual' | null;
  /** The engine that opened it ('price-engine' | 'auto-trader' | 'ai-monitor'). */
  provenanceEngine?: string | null;
  /** Short human label, e.g. "Price Engine — automated" or "Manual (opened by the trader)". */
  provenanceLabel?: string | null;
  /** POST only: the rule this turn suggests ("Activate rule"), when it read like an instruction. */
  suggestedRule?: ChatRuleSuggestion | null;
  /** POST only: that rule already exists and is active. */
  ruleExisting?: boolean;
  /** POST only: which scopes ('setup'|'pair_direction'|'pair') are already covered. */
  ruleExistingScopes?: ChatRuleScope[];
}

/**
 * Trade Rules — user-authored rules that constrain future entries.
 *
 * A rule is created from a trade (e.g. "don't approve this setup again") and is
 * enforced by the engines at entry time. Rules live in the backend's learned-pattern
 * store; the API exposes a small, UI-facing shape.
 */

/** Which dimension a rule constrains. */
export type RuleScope = 'setup' | 'pair' | 'pair_direction' | 'strategy' | 'session';

export interface TradeRule {
  id: number | string;
  title: string;
  description: string;
  scope: RuleScope;
  /** Human label for the scope, e.g. "this exact setup". */
  scopeLabel: string;
  /** 'block' stops the entry; 'warning' only annotates it. */
  severity: 'block' | 'warning';
  enabled: boolean;
  status: string;
  createdAt: string | null;
  lastTriggeredAt: string | null;
}

export interface CreateRuleFromTradeRequest {
  /** Numeric id or documentId of the trade. */
  tradeId: string | number;
  scope?: Exclude<RuleScope, 'session'>;
  severity?: 'block' | 'warning';
}

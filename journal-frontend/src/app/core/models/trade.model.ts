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

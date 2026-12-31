/**
 * 个股复盘视图的界面类型（后端视图 stock_review / stock_review_chart / stock_review_linkage）。
 * 字段照接口契约抄；取不到的值一律是 null，不是 0。界面只读，不改字段名。
 */
export type PoolKey = "zt" | "zb" | "dt" | "all";
export type LinkagePool = "zt" | "zb" | "dt";
/** 全市场 pool=all 的二级筛选：全部（严格 >5% 或 <-5%）/ 涨幅 >5% / 跌幅 < -5% */
export type PoolFilter = "all" | "up" | "down";
export type ChartMode = "intraday" | "day" | "m1" | "m5";
export type ChartResolution = "m1" | "m5" | "day" | "intraday";
export type SortDir = "asc" | "desc";

export interface StockReviewRow {
  code: string | null;
  name: string | null;
  market: string | null;
  industry: string | null;
  pct_chg: number | null;
  close: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  pre_close: number | null;
  avg_price: number | null;
  amplitude: number | null;
  turnover_rate: number | null;
  volume: number | null;
  amount: number | null;
  volume_ratio: number | null;
  open_auction_amount: number | null;
  close_auction_amount: number | null;
  auction_amount_ratio: number | null;
  float_mv: number | null;
  total_mv: number | null;
  float_mv_source: string | null;
  is_st: boolean | null;
  limit_rule: string | null;
  boards: number | null;
  board_label: string | null;
  zt_stat: string | null;
  plate_type: string | null;
  first_seal: string | null;
  last_seal: string | null;
  open_times: number | null;
  seal_fund: number | null;
  max_seal_fund: number | null;
  seal_ratio: number | null;
  seal_volume: number | null;
  limit_up_amount: number | null;
  reason: string | null;
  reason_detail: string | null;
  theme: string | null;
  close_check: string | null;
  prev_boards: number | null;
  consecutive_down: number | null;
}

export interface StockReviewCounts {
  zt: number;
  zb: number;
  dt: number;
  all: number;
  up: number;
  down: number;
}

export interface AuctionCoverage {
  covered: boolean;
  last_date: string | null;
  note: string;
}

export interface StockReviewResult {
  date: string;
  prev_date: string | null;
  pool: PoolKey;
  filter: PoolFilter;
  /** 是否包含 ST 股；默认 false（剔除 ST） */
  include_st: boolean;
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  counts: StockReviewCounts;
  rows: StockReviewRow[];
  auction: AuctionCoverage;
  source: string;
  gaps: string[];
  generated_at: string;
}

export interface ChartBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number | null;
  amount: number | null;
  avg?: number | null;
}

export interface ChartAuction {
  open_amount: number | null;
  close_amount: number | null;
  source: string;
}

export interface StockChartResult {
  date: string;
  code: string;
  name: string;
  mode: ChartMode;
  resolution: ChartResolution;
  source: string;
  source_label: string;
  cached: boolean;
  pre_close: number | null;
  pct_chg: number | null;
  bars: ChartBar[];
  auction: ChartAuction | null;
  notes: string[];
  gaps: string[];
  generated_at: string;
}

/** 分时联动的一段：和情绪复盘 ReviewStage 同形，可直接交给 StageCard 渲染 */
export interface LinkageStage {
  id: string;
  label: string;
  desc: string;
  status: "pending" | "running" | "done" | "failed" | "skipped" | "cancelled";
  text: string;
  error?: string;
  evidence_count?: number;
  audit?: {
    total: number;
    bound: number;
    derived: number;
    loose: number;
    bad_math: { raw: string; stated: number; recomputed: number; percent: boolean }[];
  };
  cited?: { id: string; line: string }[];
  unknown_cites?: string[];
}

export interface SavedLinkage {
  id: string;
  date: string;
  pool: LinkagePool;
  ai: string;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  sections: LinkageStage[];
  gaps: string[];
  settled?: boolean | null;
}

export interface LinkageRun {
  id: string;
  date: string;
  settled?: boolean | null;
  ai: string;
  started_at: string;
  finished_at: string | null;
  stages: LinkageStage[];
  gaps: string[];
  conditions?: unknown[];
  conditions_note?: string;
  done: boolean;
  outcome: "running" | "completed" | "completed_with_errors" | "failed" | "cancelled";
  saved_id: string | null;
  save_error: string | null;
}

export interface StockLinkageResult {
  date: string;
  pool: LinkagePool;
  sections: { id: "sync" | "seesaw" | "summary"; label: string; desc: string }[];
  versions: SavedLinkage[];
  runs: LinkageRun[];
  meta: { pool_total: number; local_minute_max_date: string | null; minute_source_note: string };
  method_note: string;
  generated_at: string;
}

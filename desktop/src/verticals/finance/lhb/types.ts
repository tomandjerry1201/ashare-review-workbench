/**
 * 龙虎榜视图契约(与后端 `/view/lhb_*` 一一对应)。
 * 金额单位一律为元(前端用 format.ts 转亿/万);涨跌幅 / 占比等百分比字段按「百分数数值」直接展示
 * (例如 10.0962 表示 10.0962% → +10.10%);胜率(win_rate)与板块占比(share)为 0~1 比率,
 * 由前端用 formatRatePct 换算。联动时间窗 window / 滞后字段对旧数据保持可选兼容。
 */

export interface LhbInstitution {
  inst_buy_count: number | null;
  inst_sell_count: number | null;
  inst_buy_amount: number | null;
  inst_sell_amount: number | null;
  inst_net_amount: number | null;
}

export interface LhbDailyReason {
  reason_raw: string;
  reason_norm: string | null;
  lhb_buy_amount: number | null;
  lhb_sell_amount: number | null;
  lhb_net_amount: number | null;
  net_ratio: number | null;
  deal_ratio: number | null;
  d1_chg: number | null;
  d2_chg: number | null;
  d5_chg: number | null;
  d10_chg: number | null;
  buy_seat_count: number | null;
  sell_seat_count: number | null;
  explain: string | null;
}

/** 每日榜单里用于列表/图片展示的席位胶囊摘要(金额单位元) */
export interface LhbSeatPill {
  seat_id: string;
  seat_name: string;
  short_name: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
}

export interface LhbDailyStock {
  code: string;
  name: string;
  market: string;
  board_type: string | null;
  /** 是否 ST / 退市整理;旧数据可能缺省,缺失时按名称正则兜底 */
  is_st?: boolean;
  /** 是否创业板 / 科创板;旧数据可能缺省,缺失时按板块/代码前缀兜底 */
  is_gem_or_star?: boolean;
  close: number | null;
  pct_chg: number | null;
  turnover_rate: number | null;
  amount: number | null;
  float_market_cap: number | null;
  lhb_buy_amount: number | null;
  lhb_sell_amount: number | null;
  lhb_net_amount: number | null;
  lhb_total_amount: number | null;
  net_ratio: number | null;
  deal_ratio: number | null;
  d1_chg: number | null;
  d2_chg: number | null;
  d5_chg: number | null;
  d10_chg: number | null;
  buy_seat_count: number | null;
  sell_seat_count: number | null;
  primary_reason: string | null;
  reasons: LhbDailyReason[];
  institution: LhbInstitution | null;
  /** 当日净额 > 0 的席位按净额降序前 4;旧数据可能缺省 */
  top_buy_seats?: LhbSeatPill[];
  /** 当日净额 < 0 的席位按净额升序前 4;旧数据可能缺省 */
  top_sell_seats?: LhbSeatPill[];
}

export interface LhbDailyCounts {
  stocks: number;
  events: number;
  net_buy_stocks: number;
  net_sell_stocks: number;
  total_buy: number | null;
  total_sell: number | null;
}

export interface LhbDailyResult {
  date: string | null;
  first_date: string | null;
  latest_date: string | null;
  prev_date: string | null;
  next_date: string | null;
  covered: boolean;
  trading_day: boolean | null;
  counts: LhbDailyCounts;
  stocks: LhbDailyStock[];
  notes: string[];
  money_unit: "yuan";
  generated_at: string;
}

export interface LhbStockSeatRow {
  seat_id: string;
  seat_name: string;
  short_name: string;
  seat_kind: string | null;
  side: "BUY" | "SELL";
  rank: number | null;
  buy_amount: number | null;
  sell_amount: number | null;
  net_amount: number | null;
  buy_ratio: number | null;
  sell_ratio: number | null;
  reason_raw: string;
}

export interface LhbStockResult {
  date: string;
  code: string;
  name: string;
  events: LhbDailyReason[];
  institution: LhbInstitution | null;
  seats: {
    buy: LhbStockSeatRow[];
    sell: LhbStockSeatRow[];
  };
  notes: string[];
  money_unit: "yuan";
  generated_at: string;
}

export interface LhbSeatRef {
  id: string;
  name: string;
  short_name: string;
  kind: string;
}

export interface LhbSeatSummary extends LhbSeatRef {
  first_date: string | null;
  last_date: string | null;
  trade_days: number;
  event_count: number;
  buy_count: number;
  sell_count: number;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
}

export type LhbSeatSort = "activity" | "net_amount" | "buy_amount" | "sell_amount" | "last_date" | "first_date" | "name";

export interface LhbSeatsResult {
  total: number;
  page: number;
  page_size: number;
  page_count: number;
  q: string;
  sort: string;
  order: "asc" | "desc";
  seats: LhbSeatSummary[];
  notes: string[];
  money_unit: "yuan";
  generated_at: string;
}

export interface LhbStat {
  avg: number | null;
  median: number | null;
  win_rate: number | null;
  sample: number;
  missing: number;
}

/** 席位日度买卖净额(日期升序);旧数据可能缺省 */
export interface LhbSeatDailyFlow {
  date: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  events: number;
}

/** 席位周度买卖净额(week 为周一 YYYY-MM-DD,升序);旧数据可能缺省 */
export interface LhbSeatWeeklyFlow {
  week: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  trade_days: number;
  events: number;
}

export interface LhbSeatMonthlyFlow {
  month: string;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  trade_days: number;
  events: number;
}

/** 席位风格分布里的一个分桶(买入板位 / 持有节奏 / 卖出日状态) */
export interface LhbStyleBucket {
  key: string;
  label: string;
  count: number;
  share: number;
}

export type SeatStyleSampleConfidence = "insufficient" | "low" | "medium" | "medium_high" | "high";

export interface LhbSeatBuyStyle {
  available: boolean;
  /** 有日线数据且进入买入榜并净买入的股票-日样本数 */
  sample: number;
  /** 无日线数据未计入样本的买入榜记录(主要为北交所) */
  unmatched: number;
  /** 样本可信度分级(<10 不足 / 10-19 低 / 20-49 中 / 50-99 中高 / >=100 高) */
  sample_confidence?: SeatStyleSampleConfidence;
  categories: LhbStyleBucket[];
  top_key: string | null;
  top_label: string | null;
  top_share: number | null;
  /** 有足够样本且未判混合时给出;混合/样本不足为 null */
  dominant_key: string | null;
  dominant_label: string | null;
  dominant_share: number | null;
  mixed: boolean;
  mixed_reason: "retail_aggregation" | "dispersed" | "summary_channel" | null;
  tags: string[];
  avg_limit_up_boards: number | null;
  limit_up_share: number | null;
  leader_share: number | null;
  /** 涨停日买入中有板型数据的样本数;旧数据可能缺省 */
  limit_up_shape_sample?: number;
  /** 涨停日买入板型:一字板 / T字板 / 换手板;旧数据可能缺省 */
  board_shapes?: LhbStyleBucket[];
  ditian_count?: number;
  ditian_share?: number | null;
  both_side_count?: number;
  both_side_share?: number | null;
  twenty_cm_share?: number | null;
  new_stock_share?: number | null;
  st_share?: number | null;
  note: string;
}

export interface LhbSeatSellStyle {
  available: boolean;
  sample: number;
  unmatched: number;
  buy_sample: number;
  next_day_sell: { count: number; rate: number | null };
  hold_buckets: LhbStyleBucket[];
  observed_sample: number;
  avg_hold_days: number | null;
  median_hold_days: number | null;
  sell_day_buckets: LhbStyleBucket[];
  tags: string[];
  note: string;
}

export interface LhbSeatStylePeriod {
  period: string;
  label: string;
  start_date: string;
  end_date: string;
  buy_sample: number;
  categories: LhbStyleBucket[];
  top_key: string | null;
  top_label: string | null;
  top_share: number | null;
  next_day_sell_count: number;
  next_day_sell_rate: number | null;
}

export type LhbSeatStyleDriftLevel = "stable" | "warning" | "drift" | "insufficient" | "mixed";

export interface LhbSeatStyleDrift {
  detected: boolean;
  level?: LhbSeatStyleDriftLevel;
  earlier_period: string | null;
  earlier_sample: number;
  earlier_top_key: string | null;
  earlier_top_label: string | null;
  earlier_top_share: number | null;
  recent_period: string | null;
  recent_sample: number;
  recent_top_key: string | null;
  recent_top_label: string | null;
  recent_top_share: number | null;
  note: string;
}

export interface LhbSeatDetail {
  seat: LhbSeatRef;
  summary: {
    first_date: string | null;
    last_date: string | null;
    trade_days: number;
    event_count: number;
    buy_count: number;
    sell_count: number;
    buy_amount: number;
    sell_amount: number;
    net_amount: number;
    active_months: number;
    /** 去重股票总数(含买卖);旧数据可能缺省 */
    stock_count?: number;
  };
  style: {
    board_types: { label: string; count: number; share: number }[];
    avg_pct_chg: number | null;
    avg_turnover: number | null;
    avg_float_market_cap: number | null;
    avg_buy_amount: number | null;
    avg_net_amount: number | null;
    labels: { key: string; label: string; value: string }[];
    /** 席位风格:买入板位偏好;旧数据可能缺省 */
    buy_style?: LhbSeatBuyStyle;
    /** 席位风格:卖出节奏与可观察持有;旧数据可能缺省 */
    sell_style?: LhbSeatSellStyle;
    /** 席位风格:按半年阶段;旧数据可能缺省 */
    periods?: LhbSeatStylePeriod[];
    /** 席位风格:近两个半年 vs 更早历史;旧数据可能缺省 */
    drift?: LhbSeatStyleDrift;
    /** 席位风格:自适应分段粒度;旧数据可能缺省 */
    period_granularity?: "month" | "quarter" | "half_year";
    /** 席位风格:买入样本覆盖月数;旧数据可能缺省 */
    period_span_months?: number | null;
  };
  premium: {
    d1: LhbStat;
    d2: LhbStat;
    d5: LhbStat;
    d10: LhbStat;
    note: string;
  };
  /** 日度买卖净额;日期升序。旧数据可能缺省 */
  daily?: LhbSeatDailyFlow[];
  /** 周度买卖净额;week 为周一 YYYY-MM-DD,升序。旧数据可能缺省 */
  weekly?: LhbSeatWeeklyFlow[];
  monthly: LhbSeatMonthlyFlow[];
  top_stocks: {
    code: string;
    name: string;
    buy_count: number;
    sell_count: number;
    total_buy: number;
    total_sell: number;
    net_amount: number;
    first_date: string;
    last_date: string;
    repeat_buy: boolean;
  }[];
  notes: string[];
  money_unit: "yuan";
  generated_at: string;
}

export type LhbTradeSide = "buy" | "sell" | "both";

export interface LhbSeatTrade {
  date: string;
  code: string;
  name: string;
  board_type: string | null;
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  side: LhbTradeSide;
  reasons: string[];
  primary_reason: string | null;
  pct_chg: number | null;
  d1_chg: number | null;
  d2_chg: number | null;
  d5_chg: number | null;
  d10_chg: number | null;
}

export interface LhbSeatTradesResult {
  seat: LhbSeatRef;
  total: number;
  page: number;
  page_size: number;
  page_count: number;
  from: string | null;
  to: string | null;
  side: "all" | "buy" | "sell";
  trades: LhbSeatTrade[];
  money_unit: "yuan";
  generated_at: string;
}

export interface LhbRelatedExample {
  date: string;
  code: string;
  name: string;
  other_date: string;
  /** 两个上榜日之间相隔的交易日数（same_day 为 0）;旧数据可能缺省 */
  lag_days?: number;
}

export interface LhbRelatedSeat {
  seat: LhbSeatRef;
  count: number;
  common_stocks: number;
  last_date: string;
  /** 平均 / 最大滞后交易日数;旧数据可能缺省 */
  avg_lag_days?: number | null;
  max_lag_days?: number | null;
  examples: LhbRelatedExample[];
}

export interface LhbSeatRelationsResult {
  seat: LhbSeatRef;
  /** 统计使用的交易日窗口(默认 20);旧数据可能缺省 */
  window?: number;
  same_day: LhbRelatedSeat[];
  follows: LhbRelatedSeat[];
  leads: LhbRelatedSeat[];
  notes: string[];
  generated_at: string;
}

export interface LhbPairExample {
  date: string;
  code: string;
  name: string;
  b_date?: string;
  lag_days?: number;
}

export interface LhbPairStats {
  count: number;
  common_stocks: number;
  last_date: string | null;
  avg_lag_days?: number | null;
  max_lag_days?: number | null;
  examples: LhbPairExample[];
}

export interface LhbPairTimelineItem {
  date: string;
  code: string;
  name: string;
  type: "same_day" | "a_to_b" | "b_to_a";
  b_date?: string;
  lag_days?: number;
}

/** 双席位在共同买入过的股票上的全部买入/卖出活动(含卖出);按 date desc, seat asc, code asc, 最多 120 条 */
export interface LhbSharedActivity {
  date: string;
  code: string;
  name: string;
  seat: "a" | "b";
  side: "buy" | "sell" | "both";
  buy_amount: number;
  sell_amount: number;
  net_amount: number;
  primary_reason: string | null;
}

export interface LhbPairResult {
  a: LhbSeatRef;
  b: LhbSeatRef;
  /** 统计使用的交易日窗口(默认 20);旧数据可能缺省 */
  window?: number;
  same_day: LhbPairStats;
  a_to_b: LhbPairStats;
  b_to_a: LhbPairStats;
  common_stocks: { code: string; name: string; a_buy_count: number; b_buy_count: number; last_date: string }[];
  timeline: LhbPairTimelineItem[];
  /** 共同股票池内两席位活动(含卖出);旧数据/汇总通道可能缺省或为空 */
  shared_activity?: LhbSharedActivity[];
  notes: string[];
  generated_at: string;
}

/** 联动时间窗可选交易日数(与后端 1..60 限制一致) */
export const LHB_WINDOWS = [5, 10, 20, 60] as const;
export const LHB_DEFAULT_WINDOW = 20;
export type LhbWindow = (typeof LHB_WINDOWS)[number];
/** 把 URL / 旧数据里缺省或非法的窗口规整为默认 20 */
export function asLhbWindow(v: unknown): LhbWindow {
  const n = typeof v === "number" ? v : Number(v);
  return (LHB_WINDOWS as readonly number[]).includes(n) ? (n as LhbWindow) : LHB_DEFAULT_WINDOW;
}

export interface LhbWatchRecord {
  id: string;
  seat_id: string;
  seat_name: string;
  short_name: string;
  note: string;
  last_seen: string | null;
  trade_days: number;
}

export interface LhbWatchMatch {
  seat_id: string;
  seat_name: string;
  short_name: string;
  trades: LhbSeatTrade[];
}

export interface LhbWatchResult {
  date: string | null;
  today: string;
  is_today: boolean;
  fallback_to_latest: boolean;
  latest_date: string | null;
  first_date: string | null;
  watched: LhbWatchRecord[];
  matches: LhbWatchMatch[];
  total_matches: number;
  notes: string[];
  generated_at: string;
}

/** 页内异步状态(展示组件不自己发请求,容器把结果整理成这个形状) */
export type Loadable<T> =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "done"; data: T }
  | { state: "failed"; why: string };

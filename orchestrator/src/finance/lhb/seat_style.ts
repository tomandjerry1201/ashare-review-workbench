/**
 * 龙虎榜席位风格:按日线行情口径把席位历史行为拆成「买入手法偏好」与「卖出节奏」,
 * 并按数据跨度自适应分段(月/季/半年)看阶段性风格变化。纯函数模块,只描述已发生的公开龙虎榜记录。
 *
 * 口径要点:
 * - 买入/卖出样本按「买入榜 / 卖出榜」事件口径:当日进入买入榜的股票-日计买入事件,进入卖出榜的计卖出事件;
 *   同一股票-日同时上买卖两榜的分别计入并额外统计「同日双向榜」。这避免买方榜行里很小的对手卖出被当成一次卖出。
 * - 买入手法按 `daily` + `trading_calendar` 推导:
 *   首板(连板数 1 且非反包) / 反包·弱转强(当日涨停且非连板:前 5 个交易日内曾涨停后断板,或昨日炸板未封) /
 *   一进二(2 连板) / 高标接力(>=3 连板) / 炸板(最高价触板但收盘未封) /
 *   半路·追涨(未涨停未触板且涨幅>=5%) / 深水低吸·翘板(未涨停且跌幅<=-5%、跌停或触及跌停) /
 *   回调·低吸(其余未涨停,含下跌、平盘与小幅上涨)。
 * - 附加属性:涨停日买入中的一字板 / T字板 / 换手板;地天板;20cm(创业板/科创板);次新股(上市<=365天);同日双向榜。
 * - 卖出节奏只统计买入后、同一股票后续再次进入卖出榜的记录:次日卖出=相隔 1 个交易日;
 *   20 个交易日内未见再次上榜卖出记为未观察;卖出日按涨停/上涨/下跌/大跌跌停/平盘分档。
 * - 区间自适应:买入事件跨度 <=9 个月按月、<=24 个月按季度、>24 个月按半年分段;风格变化比较最近 2 段(月为 3 段)与更早历史。
 * - 拉萨系列 / 互联网开户集中营业部是多账户汇总,不能当成单一资金风格;分布过散也标记为风格分散。
 * - 北交所等无日线数据的上榜记录不计入风格样本(unmatched 单独计数,不补 0)。
 */

export const SEAT_STYLE_HOLD_OBSERVE_DAYS = 20;
/** 少于该样本数不归纳风格标签（研究/业界经验：<10 仅展示计数） */
export const SEAT_STYLE_MIN_SAMPLE = 10;
/** 达到该样本数才给出主导手法/混杂判定（10–19 仅观察） */
export const SEAT_STYLE_DOMINANT_MIN_SAMPLE = 20;
/** 稀有形态标签的最低命中次数（避免 3 次偶然事件被贴标签） */
export const SEAT_STYLE_RARE_TAG_MIN_COUNT = 10;
export const SEAT_STYLE_DISPERSED_MIN_SAMPLE = 20;
export const SEAT_STYLE_DISPERSED_TOP_SHARE = 0.2;
/** 涨停日买入占比达到该值时按打板/接力为主,即使单一手法占比不高也不判分散。 */
export const SEAT_STYLE_LIMIT_UP_BYPASS_SHARE = 0.65;
export const SEAT_STYLE_DOMINANT_SHARE = 0.35;
export const SEAT_STYLE_LEAN_SHARE = 0.2;
export const SEAT_STYLE_ATTACK_TAG_SHARE = 0.6;
export const SEAT_STYLE_LOW_ABSORB_TAG_SHARE = 0.5;
export const SEAT_STYLE_BALANCED_MIN_LIMIT_UP = 0.4;
export const SEAT_STYLE_BALANCED_MIN_LOW_ABSORB = 0.35;
/** 主导手法的最低首位占比（低于该值只写“偏/首位”，不写“主导”） */
export const SEAT_STYLE_DOMINANT_MIN_SHARE = 0.25;
export const SEAT_STYLE_HALF_WAY_PCT = 3;
export const SEAT_STYLE_DEEP_DIP_PCT = -5;
export const SEAT_STYLE_NEW_STOCK_DAYS = 365;
export const SEAT_STYLE_ONE_WORD_TAG_SHARE = 0.3;
export const SEAT_STYLE_TWENTY_CM_TAG_SHARE = 0.3;
export const SEAT_STYLE_NEW_STOCK_TAG_SHARE = 0.25;
export const SEAT_STYLE_BOTH_SIDE_TAG_SHARE = 0.2;
export const SEAT_STYLE_DITIAN_MIN_COUNT = 3;
export const SEAT_STYLE_NEXT_DAY_TAG_RATE = 0.25;
export const SEAT_STYLE_SHORT_TAG_SHARE = 0.4;
export const SEAT_STYLE_LONG_HOLD_MEDIAN = 10;
export const SEAT_STYLE_SELL_LIMIT_UP_TAG_SHARE = 0.45;
export const SEAT_STYLE_SELL_UP_TAG_SHARE = 0.75;
export const SEAT_STYLE_SELL_DEEP_DOWN_TAG_SHARE = 0.3;
export const SEAT_STYLE_SELL_DOWN_TAG_SHARE = 0.5;
export const SEAT_STYLE_DRIFT_MIN_TOTAL = 20;
export const SEAT_STYLE_DRIFT_MIN_EARLIER = 20;
export const SEAT_STYLE_DRIFT_MIN_RECENT = 15;
export const SEAT_STYLE_DRIFT_MIN_TOP_SHARE = 0.35;
/** 确认切换:近期主导占比 >=40%,更早主导 >=35%,旧主导在近期回落 >=10pp */
export const SEAT_STYLE_DRIFT_CONFIRM_NEW_SHARE = 0.4;
export const SEAT_STYLE_DRIFT_CONFIRM_OLD_SHARE = 0.35;
export const SEAT_STYLE_DRIFT_CONFIRM_OLD_DROP = 0.1;

/** 散户/互联网开户集中席位(多账户汇总,不能视为单一资金风格)。 */
export const RETAIL_AGGREGATION_SEAT_RE = /拉萨|互联网分公司/;
/** 券商总部/分公司/交易单元常为多资金、多策略共用通道(仅提示,不直接判混杂)。 */
export const AGGREGATE_BRANCH_SEAT_RE = /(?:总部|分公司|交易单元)/;

export const SEAT_STYLE_CATEGORY_DEFS = [
  { key: "first_board", label: "首板", hint: "当日首次涨停（连板数 1），且不属于近 5 日断板反包/昨日炸板反包" },
  { key: "reversal_limit_up", label: "反包/弱转强", hint: "当日涨停且非连板：前 5 个交易日内曾涨停后断板，或前一交易日触板未封" },
  { key: "one_to_two", label: "一进二", hint: "昨日 1 连板、今日晋级 2 连板（今日连续涨停第 2 个交易日）" },
  { key: "two_to_three", label: "二进三", hint: "昨日 2 连板、今日晋级 3 连板（今日连续涨停第 3 个交易日）" },
  { key: "high_board", label: "高标接力", hint: "三进四及以上：昨日 3 连板今日晋级 4 连板，以及更高连板（今日 4 连板及以上）" },
  { key: "broken_board", label: "炸板/触板未封", hint: "当日最高价触及涨停价但收盘未封住（日线无法确认是否曾封板）" },
  { key: "half_way", label: "半路/追涨", hint: "未涨停未触板且当日涨幅 ≥3%（按收盘涨幅的近似代理）" },
  { key: "dip", label: "低吸/其他", hint: "未涨停、非深水且当日涨幅 <3%（含下跌、平盘与小幅上涨）" },
  { key: "deep_dip", label: "深水低吸/反核", hint: "盘中触及跌停或当日跌幅 ≤-5%、或最低价较前收 ≤-5% 时买入（含地天板）" },
] as const;

export const SEAT_STYLE_BOARD_SHAPE_DEFS = [
  { key: "one_word", label: "一字板", hint: "开盘即涨停且全天未开板" },
  { key: "t_board", label: "T字板", hint: "开盘涨停、盘中开板后回封" },
  { key: "turnover_board", label: "换手板", hint: "开盘未涨停、收盘封住涨停" },
] as const;

export const SEAT_STYLE_HOLD_BUCKET_DEFS = [
  { key: "next_day", label: "次日卖出" },
  { key: "short", label: "2–5 个交易日" },
  { key: "swing", label: "6–20 个交易日" },
  { key: "unobserved", label: "20 日内未再上榜卖出" },
] as const;

export const SEAT_STYLE_SELL_DAY_BUCKET_DEFS = [
  { key: "limit_up", label: "涨停日卖出" },
  { key: "up", label: "上涨日卖出（未涨停）" },
  { key: "down", label: "下跌日卖出（-5%~0）" },
  { key: "deep_down", label: "大跌/跌停日卖出（≤-5%）" },
  { key: "flat", label: "平盘卖出" },
  { key: "unknown", label: "涨跌幅缺失" },
] as const;

export type SeatStyleCategoryKey = (typeof SEAT_STYLE_CATEGORY_DEFS)[number]["key"];
export type SeatStyleBoardShapeKey = (typeof SEAT_STYLE_BOARD_SHAPE_DEFS)[number]["key"];
export type SeatStylePeriodGranularity = "month" | "quarter" | "half_year";

const CATEGORY_LABELS: Record<string, string> = Object.fromEntries(
  SEAT_STYLE_CATEGORY_DEFS.map((c) => [c.key, c.label]),
);
const PERIOD_GRANULARITY_LABEL: Record<SeatStylePeriodGranularity, string> = {
  month: "月",
  quarter: "季度",
  half_year: "半年",
};
export function seatStyleGranularityLabel(g: SeatStylePeriodGranularity): string {
  return PERIOD_GRANULARITY_LABEL[g];
}

const HALF_YEAR_PATTERN = /^(\d{4})-(\d{2})/;

function parseYearMonth(date: string): { year: number; month: number } | null {
  const m = HALF_YEAR_PATTERN.exec(date);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
  return { year, month };
}

function monthsSpanInclusive(firstDate: string, lastDate: string): number | null {
  const a = parseYearMonth(firstDate);
  const b = parseYearMonth(lastDate);
  if (!a || !b) return null;
  return (b.year - a.year) * 12 + (b.month - a.month) + 1;
}

/**
 * 根据买入事件日期与样本密度选择分段粒度:
 * - 跨度 <=6 个月:按半年(通常只有 1-2 段,做全区间画像);
 * - 跨度 >54 个月(如 7 年长历史):按半年(约 14 段);
 * - 6-54 个月:先评估季度;只有 >=4 个季度、季度样本中位数 >=15 且 >=80% 季度样本 >=10 时才下钻到季度,
 *   否则回到半年(避免近 1 年稀疏样本把季度噪声当风格)。
 */
export function chooseSeatStylePeriodGranularity(dates: readonly string[]): {
  granularity: SeatStylePeriodGranularity;
  span_months: number | null;
} {
  if (!dates.length) return { granularity: "half_year", span_months: null };
  const sorted = [...dates].sort((a, b) => (a === b ? 0 : a < b ? -1 : 1));
  const span = monthsSpanInclusive(sorted[0]!, sorted[sorted.length - 1]!);
  if (span === null) return { granularity: "half_year", span_months: null };
  if (span > 6 && span <= 54) {
    const counts = new Map<string, number>();
    for (const d of sorted) {
      const p = seatStylePeriodOf(d, "quarter");
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    const vals = [...counts.values()].sort((a, b) => a - b);
    const medianVal = vals.length ? median(vals) ?? 0 : 0;
    const denseShare = vals.length ? vals.filter((v) => v >= 10).length / vals.length : 0;
    if (vals.length >= 4 && medianVal >= 15 && denseShare >= 0.8) {
      return { granularity: "quarter", span_months: span };
    }
  }
  return { granularity: "half_year", span_months: span };
}

export function seatStylePeriodOf(date: string, granularity: SeatStylePeriodGranularity = "half_year"): string {
  const m = parseYearMonth(date);
  if (!m) return "未知";
  if (granularity === "month") return `${m.year}-${String(m.month).padStart(2, "0")}`;
  if (granularity === "quarter") return `${m.year}Q${Math.floor((m.month - 1) / 3) + 1}`;
  return `${m.year}H${m.month <= 6 ? 1 : 2}`;
}

export function seatStylePeriodLabel(period: string, granularity: SeatStylePeriodGranularity = "half_year"): string {
  if (granularity === "month") {
    const m = /^(\d{4})-(\d{2})$/.exec(period);
    return m ? `${m[1]}年${Number(m[2])}月` : period;
  }
  if (granularity === "quarter") {
    const m = /^(\d{4})Q([1-4])$/.exec(period);
    if (!m) return period;
    return `${m[1]}年${["一", "二", "三", "四"][Number(m[2]) - 1]}季度`;
  }
  const m = /^(\d{4})H([12])$/.exec(period);
  return m ? `${m[1]} ${m[2] === "1" ? "上半年" : "下半年"}` : period;
}

export type SeatStyleSampleConfidence = "insufficient" | "low" | "medium" | "medium_high" | "high";

export function seatStyleSampleConfidence(sample: number): SeatStyleSampleConfidence {
  if (sample < 10) return "insufficient";
  if (sample < 20) return "low";
  if (sample < 50) return "medium";
  if (sample < 100) return "medium_high";
  return "high";
}

export interface SeatStyleRow {
  trade_date: string;
  code: string;
  buy_amount: number;
  sell_amount: number;
  /** 交易日历序号(用于判断是否为相邻交易日) */
  seq: number;
  /** 当日是否进入买入榜 / 卖出榜(同一股票-日可同时为真) */
  has_buy_side: boolean;
  has_sell_side: boolean;
  /** 是否在 daily 中匹配到该股票-日日线;false 时不计入风格样本(如北交所) */
  has_daily: boolean;
  pct_chg: number | null;
  pre_close: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  limit_up_price: number | null;
  limit_down_price: number | null;
  limit_up_flag: number;
  limit_down_flag: number;
  board_type: string | null;
  list_date: string | null;
  is_st: number;
  /** 当日连板数(当日涨停;非涨停/缺失为 0) */
  boards: number;
  /** 当日全市场最高连板数(涨停股最大 boards;没有涨停为 0) */
  max_boards: number;
  /** 当日前一次涨停距当日的交易日数(仅首板行有意义;前 5 个交易日内曾涨停=反包) */
  prev_lu_gap: number | null;
  prev_pct_chg: number | null;
  prev_high: number | null;
  prev_limit_up_price: number | null;
  prev_limit_up_flag: number;
}

export interface LhbStyleBucket {
  key: string;
  label: string;
  count: number;
  share: number;
}

export interface LhbSeatBuyStyle {
  available: boolean;
  /** 有日线数据且进入买入榜的股票-日样本数 */
  sample: number;
  /** 无日线数据未计入样本的买入榜记录(主要为北交所) */
  unmatched: number;
  /** 样本可信度分级（按有日线的买入榜样本数） */
  sample_confidence: SeatStyleSampleConfidence;
  categories: LhbStyleBucket[];
  top_key: string | null;
  top_label: string | null;
  top_share: number | null;
  /** 仅在有足够样本且未判混合时给出;混合/样本不足为 null */
  dominant_key: string | null;
  dominant_label: string | null;
  dominant_share: number | null;
  mixed: boolean;
  mixed_reason: "retail_aggregation" | "dispersed" | "summary_channel" | null;
  tags: string[];
  avg_limit_up_boards: number | null;
  limit_up_share: number | null;
  leader_share: number | null;
  /** 涨停日买入中有板型数据的样本数 */
  limit_up_shape_sample: number;
  /** 涨停日买入板型:一字板 / T字板 / 换手板;share 分母为 limit_up_shape_sample */
  board_shapes: LhbStyleBucket[];
  ditian_count: number;
  ditian_share: number | null;
  both_side_count: number;
  both_side_share: number | null;
  twenty_cm_share: number | null;
  new_stock_share: number | null;
  st_share: number | null;
  note: string;
}

export interface LhbSeatSellStyle {
  available: boolean;
  /** 有日线数据且进入卖出榜的股票-日样本数 */
  sample: number;
  unmatched: number;
  /** 配对分母:有日线数据的买入榜事件数 */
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
  /** 漂移判定级别:stable 未变 / warning 有变化但未达确认阈值 / drift 已确认 / insufficient 样本不足 / mixed 混杂通道 */
  level: LhbSeatStyleDriftLevel;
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

export interface LhbSeatStyleAnalysis {
  available: boolean;
  /** 分段粒度(按买入事件日期跨度与样本密度自适应) */
  period_granularity: SeatStylePeriodGranularity;
  /** 买入样本起止日期覆盖的月数(含首尾月);无买入样本为 null */
  period_span_months: number | null;
  buy_style: LhbSeatBuyStyle;
  sell_style: LhbSeatSellStyle;
  periods: LhbSeatStylePeriod[];
  drift: LhbSeatStyleDrift;
}

export interface BuildSeatStyleOptions {
  seatName: string;
  /** 源端汇总通道(机构专用 / 沪深股通专用 / seat_kind != 营业部) */
  summarySeat: boolean;
  dailyAvailable: boolean;
}

function roundTo(v: number, digits: number): number {
  return Number(v.toFixed(digits));
}

function zeroCounts(defs: readonly { key: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of defs) out[d.key] = 0;
  return out;
}

function buildBuckets(
  defs: readonly { key: string; label: string }[],
  counts: Record<string, number>,
  total: number,
): LhbStyleBucket[] {
  return defs.map((d) => {
    const count = counts[d.key] ?? 0;
    return {
      key: d.key,
      label: d.label,
      count,
      share: total > 0 ? roundTo(count / total, 4) : 0,
    };
  });
}

function pickTop(buckets: readonly LhbStyleBucket[]): LhbStyleBucket | null {
  let top: LhbStyleBucket | null = null;
  for (const b of buckets) {
    if (b.count <= 0) continue;
    if (!top || b.count > top.count) top = b;
  }
  return top;
}

function touchedLimit(row: Pick<SeatStyleRow, "high" | "limit_up_price">): boolean {
  return row.high !== null && row.limit_up_price !== null && row.limit_up_price > 0
    && row.high >= row.limit_up_price - 1e-6;
}

function touchedLimitDown(row: Pick<SeatStyleRow, "low" | "limit_down_price">): boolean {
  return row.low !== null && row.limit_down_price !== null && row.limit_down_price > 0
    && row.low <= row.limit_down_price + 1e-6;
}

/** 涨停日板型:一字 / T字 / 换手;开高低或涨停价缺失时返回 null(不计入板型样本)。 */
export function classifySeatBoardShape(
  row: Pick<SeatStyleRow, "limit_up_flag" | "open" | "low" | "limit_up_price">,
): SeatStyleBoardShapeKey | null {
  if (row.limit_up_flag !== 1) return null;
  if (row.open === null || row.low === null || row.limit_up_price === null || row.limit_up_price <= 0) return null;
  if (row.open >= row.limit_up_price - 1e-6) {
    return row.low >= row.limit_up_price - 1e-6 ? "one_word" : "t_board";
  }
  return "turnover_board";
}

/** 买入当日手法分类;纯函数,便于核对口径。 */
export function classifySeatStyleRow(
  row: Pick<SeatStyleRow,
    | "limit_up_flag" | "limit_down_flag" | "boards" | "pct_chg" | "pre_close" | "high" | "low"
    | "limit_up_price" | "limit_down_price" | "prev_lu_gap" | "prev_high" | "prev_limit_up_price" | "prev_limit_up_flag"
  >,
): SeatStyleCategoryKey {
  // 跌停/地天反核优先（排除天地板：触板但收盘未涨停，归入炸板/触板未封）
  const limitDownReversal = touchedLimitDown(row) && !(touchedLimit(row) && row.limit_up_flag !== 1);
  if (limitDownReversal) return "deep_dip";
  if (row.limit_up_flag === 1) {
    if (row.boards >= 4) return "high_board";
    if (row.boards === 3) return "two_to_three";
    if (row.boards === 2) return "one_to_two";
    const prevTouched = row.prev_limit_up_flag === 0 && row.prev_high !== null
      && row.prev_limit_up_price !== null && row.prev_limit_up_price > 0
      && row.prev_high >= row.prev_limit_up_price - 1e-6;
    const gap = row.prev_lu_gap;
    if (prevTouched || (gap !== null && gap >= 2 && gap <= 6)) return "reversal_limit_up";
    return "first_board";
  }
  if (touchedLimit(row)) return "broken_board";
  const intradayDipPct = row.low !== null && row.pre_close !== null && row.pre_close > 0
    ? ((row.low / row.pre_close) - 1) * 100
    : null;
  if (row.limit_down_flag === 1 || (row.pct_chg ?? 0) <= SEAT_STYLE_DEEP_DIP_PCT
    || (intradayDipPct !== null && intradayDipPct <= SEAT_STYLE_DEEP_DIP_PCT)) {
    return "deep_dip";
  }
  if ((row.pct_chg ?? 0) >= SEAT_STYLE_HALF_WAY_PCT) return "half_way";
  return "dip";
}

function dominantTag(key: string): string {
  switch (key) {
    case "first_board": return "首板为主";
    case "reversal_limit_up": return "反包/弱转强为主";
    case "one_to_two": return "一进二接力为主";
    case "two_to_three": return "二进三接力为主";
    case "high_board": return "高标接力为主";
    case "broken_board": return "炸板博弈为主";
    case "half_way": return "半路/追涨为主";
    case "deep_dip": return "深水低吸/翘板为主";
    case "dip": return "回调/低吸为主";
    default: return CATEGORY_LABELS[key] ?? key;
  }
}

function leanTag(key: string): string {
  switch (key) {
    case "first_board": return "偏首板";
    case "reversal_limit_up": return "偏反包/弱转强";
    case "one_to_two": return "偏一进二";
    case "two_to_three": return "偏二进三";
    case "high_board": return "偏高标接力";
    case "broken_board": return "偏炸板博弈";
    case "half_way": return "偏半路/追涨";
    case "deep_dip": return "偏深水低吸";
    case "dip": return "偏回调/低吸";
    default: return `偏${CATEGORY_LABELS[key] ?? key}`;
  }
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface PeriodAcc {
  period: string;
  start_date: string;
  end_date: string;
  sample: number;
  counts: Record<string, number>;
  next_day_sell_count: number;
}

function periodRangeLabel(periods: readonly LhbSeatStylePeriod[]): string | null {
  if (!periods.length) return null;
  const first = periods[0]!.period;
  const last = periods[periods.length - 1]!.period;
  return first === last ? first : `${first}–${last}`;
}

function aggregatePeriods(periods: readonly LhbSeatStylePeriod[]): {
  sample: number;
  categories: LhbStyleBucket[];
  top: LhbStyleBucket | null;
} {
  const counts = zeroCounts(SEAT_STYLE_CATEGORY_DEFS);
  let sample = 0;
  for (const p of periods) {
    sample += p.buy_sample;
    for (const c of p.categories) counts[c.key] = (counts[c.key] ?? 0) + c.count;
  }
  const categories = buildBuckets(SEAT_STYLE_CATEGORY_DEFS, counts, sample);
  return { sample, categories, top: pickTop(categories) };
}

function pctText(share: number | null): string {
  return share === null ? "—" : `${(share * 100).toFixed(1)}%`;
}

function isGemOrStar(row: Pick<SeatStyleRow, "board_type" | "code">): boolean {
  const bt = (row.board_type ?? "").trim();
  if (bt === "创业板" || bt === "科创板") return true;
  if (bt === "主板" || bt === "北交所" || bt === "深市主板" || bt === "沪市主板") return false;
  return /^(?:300|301|688|689)/.test(row.code);
}

function isNewStock(row: Pick<SeatStyleRow, "list_date" | "trade_date">): boolean | null {
  const ld = row.list_date;
  if (!ld) return null;
  const a = Date.parse(`${ld.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${row.trade_date.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return (b - a) / 86400000 <= SEAT_STYLE_NEW_STOCK_DAYS && b >= a;
}

export function buildSeatStyleAnalysis(
  rows: readonly SeatStyleRow[],
  opts: BuildSeatStyleOptions,
): LhbSeatStyleAnalysis {
  const matchedRows = rows.filter((r) => r.has_daily);
  // 买入事件:单日榜、进入买入榜且净买入;卖出事件:单日榜、进入卖出榜且净卖出(避免把做T/小额对手单当兑现)
  const isBuyEvent = (r: SeatStyleRow): boolean =>
    r.has_buy_side && r.buy_amount > 0 && r.buy_amount > r.sell_amount;
  const isSellEvent = (r: SeatStyleRow): boolean =>
    r.has_sell_side && r.sell_amount > 0 && r.sell_amount > r.buy_amount;
  const allBuyEvents = rows.filter(isBuyEvent);
  const allSellEvents = rows.filter(isSellEvent);
  const buyRows = matchedRows.filter(isBuyEvent);
  const sellRows = matchedRows.filter(isSellEvent);
  const matchedBuy = buyRows.length;
  const matchedSell = sellRows.length;
  const unmatchedBuy = Math.max(0, allBuyEvents.length - matchedBuy);
  const unmatchedSell = Math.max(0, allSellEvents.length - matchedSell);
  const hasSample = opts.dailyAvailable && matchedRows.length > 0;

  // ---------------- 买入手法 ----------------
  const buyCounts = zeroCounts(SEAT_STYLE_CATEGORY_DEFS);
  const shapeCounts = zeroCounts(SEAT_STYLE_BOARD_SHAPE_DEFS);
  let limitUpCount = 0;
  let limitUpBoardsSum = 0;
  let limitUpShapeSample = 0;
  let leaderCount = 0;
  let ditianCount = 0;
  let bothSideCount = 0;
  let twentyCount = 0;
  let newStockCount = 0;
  let newStockSample = 0;
  let stCount = 0;
  for (const r of buyRows) {
    const cat = classifySeatStyleRow(r);
    buyCounts[cat] = (buyCounts[cat] ?? 0) + 1;
    if (r.limit_up_flag === 1) {
      limitUpCount += 1;
      limitUpBoardsSum += Math.max(r.boards, 1);
      const shape = classifySeatBoardShape(r);
      if (shape) {
        shapeCounts[shape] = (shapeCounts[shape] ?? 0) + 1;
        limitUpShapeSample += 1;
      }
      if (touchedLimitDown(r)) ditianCount += 1;
    }
    if (r.max_boards >= 2 && r.boards === r.max_boards) leaderCount += 1;
    if (r.has_sell_side) bothSideCount += 1;
    if (isGemOrStar(r)) twentyCount += 1;
    if (r.is_st === 1) stCount += 1;
    const isNew = isNewStock(r);
    if (isNew !== null) {
      newStockSample += 1;
      if (isNew) newStockCount += 1;
    }
  }
  const buyCategories = buildBuckets(SEAT_STYLE_CATEGORY_DEFS, buyCounts, matchedBuy);
  const boardShapes = buildBuckets(SEAT_STYLE_BOARD_SHAPE_DEFS, shapeCounts, limitUpShapeSample);
  const buyTop = pickTop(buyCategories);
  const limitUpShare = matchedBuy > 0 ? roundTo(limitUpCount / matchedBuy, 4) : null;
  const avgLimitUpBoards = limitUpCount > 0 ? roundTo(limitUpBoardsSum / limitUpCount, 2) : null;
  const leaderShare = matchedBuy > 0 ? roundTo(leaderCount / matchedBuy, 4) : null;
  const ditianShare = matchedBuy > 0 ? roundTo(ditianCount / matchedBuy, 4) : null;
  const bothSideShare = matchedBuy > 0 ? roundTo(bothSideCount / matchedBuy, 4) : null;
  const twentyCmShare = matchedBuy > 0 ? roundTo(twentyCount / matchedBuy, 4) : null;
  const newStockShare = newStockSample > 0 ? roundTo(newStockCount / newStockSample, 4) : null;
  const stShare = matchedBuy > 0 ? roundTo(stCount / matchedBuy, 4) : null;
  const lowAbsorbShare = matchedBuy > 0
    ? ((buyCounts.dip ?? 0) + (buyCounts.deep_dip ?? 0)) / matchedBuy
    : 0;
  const oneWordOrTCount = (shapeCounts.one_word ?? 0) + (shapeCounts.t_board ?? 0);
  const oneWordOrTShare = limitUpShapeSample > 0 ? oneWordOrTCount / limitUpShapeSample : null;
  const sampleConfidence = seatStyleSampleConfidence(matchedBuy);

  const buyTags: string[] = [];
  let mixed = false;
  let mixedReason: LhbSeatBuyStyle["mixed_reason"] = null;
  if (!opts.dailyAvailable || matchedRows.length === 0) {
    buyTags.push("暂无日线样本");
  } else if (opts.summarySeat) {
    mixed = true;
    mixedReason = "summary_channel";
    buyTags.push("汇总通道（非单一营业部）");
  } else if (matchedBuy < SEAT_STYLE_MIN_SAMPLE) {
    if (RETAIL_AGGREGATION_SEAT_RE.test(opts.seatName)) buyTags.push("散户聚集席位（多账户汇总）");
    buyTags.push("样本不足（<10 次），不归纳风格");
  } else if (RETAIL_AGGREGATION_SEAT_RE.test(opts.seatName)) {
    mixed = true;
    mixedReason = "retail_aggregation";
    buyTags.push("散户聚集席位（多账户汇总）", "风格混杂（无单一主导）");
  } else if (matchedBuy < SEAT_STYLE_DOMINANT_MIN_SAMPLE) {
    buyTags.push("样本有限（10–19 次，仅供参考）");
  } else {
    const dispersed = matchedBuy >= SEAT_STYLE_DISPERSED_MIN_SAMPLE
      && (buyTop?.share ?? 0) < SEAT_STYLE_DISPERSED_TOP_SHARE
      && (limitUpShare ?? 0) < SEAT_STYLE_LIMIT_UP_BYPASS_SHARE
      && lowAbsorbShare < SEAT_STYLE_LOW_ABSORB_TAG_SHARE;
    mixed = dispersed;
    if (mixed) {
      mixedReason = "dispersed";
      buyTags.push("风格分散（无明显主导）");
    } else if (buyTop) {
      if ((limitUpShare ?? 0) >= SEAT_STYLE_ATTACK_TAG_SHARE) {
        buyTags.push("涨停日买入为主");
      } else if (lowAbsorbShare >= SEAT_STYLE_LOW_ABSORB_TAG_SHARE) {
        const lowTop = buyTop.key === "dip" || buyTop.key === "deep_dip";
        if (!lowTop || buyTop.share < SEAT_STYLE_DOMINANT_SHARE) buyTags.push("低吸为主");
      } else if ((limitUpShare ?? 0) >= SEAT_STYLE_BALANCED_MIN_LIMIT_UP
        && lowAbsorbShare >= SEAT_STYLE_BALANCED_MIN_LOW_ABSORB) {
        buyTags.push("打板与低吸并重");
      }
      if (buyTop.share >= SEAT_STYLE_DOMINANT_SHARE) buyTags.push(dominantTag(buyTop.key));
      else if (buyTop.share >= SEAT_STYLE_LEAN_SHARE) buyTags.push(leanTag(buyTop.key));
      if (oneWordOrTShare !== null && oneWordOrTShare >= SEAT_STYLE_ONE_WORD_TAG_SHARE
        && oneWordOrTCount >= SEAT_STYLE_RARE_TAG_MIN_COUNT) {
        buyTags.push("一字/T字排板较多");
      }
      if (twentyCmShare !== null && twentyCmShare >= SEAT_STYLE_TWENTY_CM_TAG_SHARE
        && twentyCount >= SEAT_STYLE_RARE_TAG_MIN_COUNT) {
        buyTags.push("20cm偏多");
      }
      if (newStockShare !== null && newStockShare >= SEAT_STYLE_NEW_STOCK_TAG_SHARE
        && newStockCount >= SEAT_STYLE_RARE_TAG_MIN_COUNT) {
        buyTags.push("次新股参与多");
      }
      if (bothSideShare !== null && bothSideShare >= SEAT_STYLE_BOTH_SIDE_TAG_SHARE
        && bothSideCount >= SEAT_STYLE_RARE_TAG_MIN_COUNT) {
        buyTags.push("同日双向榜较多");
      }
      if (stShare !== null && stShare >= 0.5 && stCount >= SEAT_STYLE_RARE_TAG_MIN_COUNT) {
        buyTags.push("ST股为主");
      }
      if (ditianCount >= SEAT_STYLE_RARE_TAG_MIN_COUNT && (ditianShare ?? 0) >= 0.01) {
        buyTags.push("有地天板参与");
      }
    }
  }
  if (!opts.summarySeat && AGGREGATE_BRANCH_SEAT_RE.test(opts.seatName)) {
    buyTags.push("总部/分公司/交易单元通道（可能多资金共用）");
  }
  const dominant = !mixed && matchedBuy >= SEAT_STYLE_DOMINANT_MIN_SAMPLE
    && buyTop && buyTop.share >= SEAT_STYLE_DOMINANT_MIN_SHARE ? buyTop : null;

  const buyNoteParts: string[] = [];
  if (!opts.dailyAvailable) {
    buyNoteParts.push("未找到日线表 daily，无法统计席位买入手法与卖出节奏。");
  } else if (matchedRows.length === 0) {
    buyNoteParts.push("日线表 daily 中没有匹配到该席位的上榜记录，暂无席位风格统计。");
  } else {
    buyNoteParts.push(
      "只统计单日榜（连续三日累计榜为区间金额，不能对应到单日买点，未计入）；买入事件=进入买入榜且净买入，"
      + "卖出事件=进入卖出榜且净卖出；日线只能看到收盘结果，不能还原真实成交时点/价格，以下均为行为代理口径。",
    );
    buyNoteParts.push(
      "买入手法按日线计算：首板=连板数 1 且非反包，反包/弱转强=当日涨停且非连板（前 5 个交易日内曾涨停后断板，或昨日触板未封），"
      + "一进二=昨日 1 连板、今日晋级 2 连板，二进三=昨日 2 连板、今日晋级 3 连板，高标接力=三进四及以上（今日 4 连板及以上），炸板/触板未封=最高价触及涨停价但收盘未封，"
      + "半路/追涨=未涨停未触板且涨幅 ≥3%，深水低吸/反核=盘中触及跌停、跌幅 ≤-5% 或最低价较前收 ≤-5%，"
      + "低吸/其他=其余未涨停（含下跌、平盘与小幅上涨）。",
    );
    buyNoteParts.push(
      "连板数按交易日历由日线连续涨停序列推导；涨停板型：一字板=开盘涨停且全天未开板，T字板=开盘涨停盘中开板回封，"
      + "换手板=开盘未涨停收盘封板；地天板=盘中触及跌停后收盘涨停；20cm=创业板/科创板；"
      + "次新股=上市 ≤365 天（以有上市日期的样本为分母）；同日双向榜=同一股票-日同时进入买卖两榜；"
      + "样本 <10 不归纳风格，10–19 仅作观察，≥20 才给主导/混杂判定；稀有形态标签要求命中 ≥10 次。",
    );
    buyNoteParts.push(
      "分段区间按数据跨度与样本密度自适应：跨度 ≤6 个月或 >54 个月按半年；6–54 个月在季度样本中位数 ≥15 且 ≥80% 季度样本 ≥10 时按季度，否则按半年。",
    );
    if (unmatchedBuy > 0) {
      buyNoteParts.push(`另有 ${unmatchedBuy.toLocaleString("en-US")} 条单日榜买入记录无日线数据（主要为北交所）未计入样本。`);
    }
  }

  const buyStyle: LhbSeatBuyStyle = {
    available: hasSample,
    sample: matchedBuy,
    unmatched: unmatchedBuy,
    sample_confidence: sampleConfidence,
    categories: buyCategories,
    top_key: buyTop?.key ?? null,
    top_label: buyTop?.label ?? null,
    top_share: buyTop?.share ?? null,
    dominant_key: dominant?.key ?? null,
    dominant_label: dominant?.label ?? null,
    dominant_share: dominant?.share ?? null,
    mixed,
    mixed_reason: mixedReason,
    tags: buyTags,
    avg_limit_up_boards: avgLimitUpBoards,
    limit_up_share: limitUpShare,
    leader_share: leaderShare,
    limit_up_shape_sample: limitUpShapeSample,
    board_shapes: boardShapes,
    ditian_count: ditianCount,
    ditian_share: ditianShare,
    both_side_count: bothSideCount,
    both_side_share: bothSideShare,
    twenty_cm_share: twentyCmShare,
    new_stock_share: newStockShare,
    st_share: stShare,
    note: buyNoteParts.join(""),
  };

  // ---------------- 卖出节奏 ----------------
  const sellDayCounts = zeroCounts(SEAT_STYLE_SELL_DAY_BUCKET_DEFS);
  for (const r of sellRows) {
    let key: string;
    const intradayDipPct = r.low !== null && r.pre_close !== null && r.pre_close > 0
      ? ((r.low / r.pre_close) - 1) * 100
      : null;
    if (r.limit_up_flag === 1) key = "limit_up";
    else if (r.pct_chg === null) key = "unknown";
    else if (r.limit_down_flag === 1 || touchedLimitDown(r) || r.pct_chg <= SEAT_STYLE_DEEP_DIP_PCT
      || (intradayDipPct !== null && intradayDipPct <= SEAT_STYLE_DEEP_DIP_PCT)) key = "deep_down";
    else if (r.pct_chg > 0) key = "up";
    else if (r.pct_chg < 0) key = "down";
    else key = "flat";
    sellDayCounts[key] = (sellDayCounts[key] ?? 0) + 1;
  }
  const sellDayBuckets = buildBuckets(SEAT_STYLE_SELL_DAY_BUCKET_DEFS, sellDayCounts, matchedSell);

  // 按股票分组,倒序扫描找「买入榜事件后下一次卖出榜事件」的交易日间隔
  const byCode = new Map<string, SeatStyleRow[]>();
  for (const r of matchedRows) {
    const arr = byCode.get(r.code);
    if (arr) arr.push(r);
    else byCode.set(r.code, [r]);
  }
  const gapByBuy = new Map<SeatStyleRow, number | null>();
  for (const arr of byCode.values()) {
    arr.sort((a, b) => a.seq - b.seq);
    let nextSellSeq: number | null = null;
    for (let i = arr.length - 1; i >= 0; i--) {
      const r = arr[i]!;
      if (isBuyEvent(r)) {
        gapByBuy.set(r, nextSellSeq === null ? null : nextSellSeq - r.seq);
      }
      if (isSellEvent(r)) nextSellSeq = r.seq;
    }
  }

  // 自适应分段:按买入事件日期跨度与样本密度选粒度,再聚合
  const matchedDates = buyRows.map((r) => r.trade_date);
  const granularityInfo = chooseSeatStylePeriodGranularity(matchedDates);
  const granularity: SeatStylePeriodGranularity = granularityInfo.granularity;

  const periodMap = new Map<string, PeriodAcc>();
  const ensurePeriod = (period: string, date: string): PeriodAcc => {
    let acc = periodMap.get(period);
    if (!acc) {
      acc = {
        period,
        start_date: date,
        end_date: date,
        sample: 0,
        counts: zeroCounts(SEAT_STYLE_CATEGORY_DEFS),
        next_day_sell_count: 0,
      };
      periodMap.set(period, acc);
    }
    if (date < acc.start_date) acc.start_date = date;
    if (date > acc.end_date) acc.end_date = date;
    return acc;
  };

  let nextDayCount = 0;
  let shortCount = 0;
  let swingCount = 0;
  let unobservedCount = 0;
  const observedGaps: number[] = [];
  for (const r of buyRows) {
    const cat = classifySeatStyleRow(r);
    const period = seatStylePeriodOf(r.trade_date, granularity);
    const acc = ensurePeriod(period, r.trade_date);
    acc.sample += 1;
    acc.counts[cat] = (acc.counts[cat] ?? 0) + 1;
    const gap = gapByBuy.get(r) ?? null;
    if (gap !== null && gap >= 1 && gap <= SEAT_STYLE_HOLD_OBSERVE_DAYS) {
      observedGaps.push(gap);
      if (gap === 1) {
        nextDayCount += 1;
        acc.next_day_sell_count += 1;
      } else if (gap <= 5) shortCount += 1;
      else swingCount += 1;
    } else {
      unobservedCount += 1;
    }
  }

  const holdCounts: Record<string, number> = {
    next_day: nextDayCount,
    short: shortCount,
    swing: swingCount,
    unobserved: unobservedCount,
  };
  const holdBuckets = buildBuckets(SEAT_STYLE_HOLD_BUCKET_DEFS, holdCounts, matchedBuy);
  const observedSample = observedGaps.length;
  const avgHold = observedSample > 0
    ? roundTo(observedGaps.reduce((a, b) => a + b, 0) / observedSample, 2)
    : null;
  const medianRaw = median(observedGaps);
  const medianHold = medianRaw === null ? null : roundTo(medianRaw, 2);
  const nextDayRate = matchedBuy > 0 ? roundTo(nextDayCount / matchedBuy, 4) : null;

  const sellTags: string[] = [];
  if (!opts.dailyAvailable || matchedRows.length === 0) {
    sellTags.push("暂无日线样本");
  } else if (matchedBuy < SEAT_STYLE_MIN_SAMPLE) {
    sellTags.push("样本不足（<10 次），不归纳卖出节奏");
  } else if (matchedBuy < SEAT_STYLE_DOMINANT_MIN_SAMPLE) {
    sellTags.push("样本有限（10–19 次，仅供参考）");
  } else {
    if (nextDayRate !== null && nextDayRate >= SEAT_STYLE_NEXT_DAY_TAG_RATE) {
      sellTags.push("次日兑现倾向较高");
    }
    const shortShare = matchedBuy > 0 ? (nextDayCount + shortCount) / matchedBuy : 0;
    if (shortShare >= SEAT_STYLE_SHORT_TAG_SHARE) {
      sellTags.push("短线快进快出");
    }
    if (observedSample >= 5 && medianHold !== null && medianHold >= SEAT_STYLE_LONG_HOLD_MEDIAN) {
      sellTags.push("持有周期偏长");
    }
    if (matchedSell >= 10) {
      const luShare = (sellDayCounts.limit_up ?? 0) / matchedSell;
      const upShare = ((sellDayCounts.limit_up ?? 0) + (sellDayCounts.up ?? 0)) / matchedSell;
      const downShare = (sellDayCounts.down ?? 0) / matchedSell;
      const deepShare = (sellDayCounts.deep_down ?? 0) / matchedSell;
      if (luShare >= SEAT_STYLE_SELL_LIMIT_UP_TAG_SHARE) sellTags.push("涨停日卖出占比高");
      else if (upShare >= SEAT_STYLE_SELL_UP_TAG_SHARE) sellTags.push("偏强势卖出");
      else if (deepShare >= SEAT_STYLE_SELL_DEEP_DOWN_TAG_SHARE) sellTags.push("大跌/跌停日卖出较多");
      else if (downShare >= SEAT_STYLE_SELL_DOWN_TAG_SHARE) sellTags.push("偏弱势卖出");
    }
    if (!sellTags.length) sellTags.push("卖出节奏无明显偏向");
  }

  const sellNoteParts: string[] = [];
  if (!opts.dailyAvailable) {
    sellNoteParts.push("未找到日线表 daily，无法统计卖出节奏。");
  } else if (matchedRows.length === 0) {
    sellNoteParts.push("日线表 daily 中没有匹配到该席位的上榜记录，暂无卖出节奏统计。");
  } else {
    sellNoteParts.push(
      "只统计单日榜；卖出样本=进入卖出榜且净卖出，买入样本=进入买入榜且净买入；同时上买卖两榜的按净额方向归入相应样本。"
      + `持有节奏只统计买入榜事件后、同一股票后续再次进入卖出榜且净卖出的记录：次日卖出=相隔 1 个交易日；`
      + `买入后 ${SEAT_STYLE_HOLD_OBSERVE_DAYS} 个交易日内未见再次上榜卖出记为未观察；`
      + "龙虎榜只披露前五席位，未上榜的卖出不可见，因此次日卖出率/持有间隔是可见口径的下界。",
    );
    sellNoteParts.push("卖出日状态按卖出榜当日的涨停/上涨/下跌/大跌跌停/平盘分档；大跌/跌停口径为跌幅 ≤-5%、跌停或盘中触及跌停。");
    if (unmatchedBuy > 0) sellNoteParts.push(`另有 ${unmatchedBuy.toLocaleString("en-US")} 条单日榜买入记录无日线数据未计入买入样本。`);
    if (unmatchedSell > 0) sellNoteParts.push(`另有 ${unmatchedSell.toLocaleString("en-US")} 条单日榜卖出记录无日线数据未计入卖出样本。`);
  }

  const sellStyle: LhbSeatSellStyle = {
    available: hasSample,
    sample: matchedSell,
    unmatched: unmatchedSell,
    buy_sample: matchedBuy,
    next_day_sell: { count: nextDayCount, rate: nextDayRate },
    hold_buckets: holdBuckets,
    observed_sample: observedSample,
    avg_hold_days: avgHold,
    median_hold_days: medianHold,
    sell_day_buckets: sellDayBuckets,
    tags: sellTags,
    note: sellNoteParts.join(""),
  };

  // ---------------- 分阶段 ----------------
  const periods: LhbSeatStylePeriod[] = [...periodMap.values()]
    .sort((a, b) => (a.period === b.period ? 0 : a.period < b.period ? -1 : 1))
    .map((acc) => {
      const categories = buildBuckets(SEAT_STYLE_CATEGORY_DEFS, acc.counts, acc.sample);
      const top = pickTop(categories);
      return {
        period: acc.period,
        label: seatStylePeriodLabel(acc.period, granularity),
        start_date: acc.start_date,
        end_date: acc.end_date,
        buy_sample: acc.sample,
        categories,
        top_key: top?.key ?? null,
        top_label: top?.label ?? null,
        top_share: top?.share ?? null,
        next_day_sell_count: acc.next_day_sell_count,
        next_day_sell_rate: acc.sample > 0 ? roundTo(acc.next_day_sell_count / acc.sample, 4) : null,
      };
    });

  // ---------------- 风格变化 ----------------
  const recentCount = granularity === "month" ? 3 : 2;
  const recentPeriods = periods.slice(-recentCount);
  const earlierPeriods = periods.slice(0, Math.max(0, periods.length - recentCount));
  const earlier = aggregatePeriods(earlierPeriods);
  const recent = aggregatePeriods(recentPeriods);
  const earlierPeriodLabel = periodRangeLabel(earlierPeriods);
  const recentPeriodLabel = periodRangeLabel(recentPeriods);
  const drift: LhbSeatStyleDrift = {
    detected: false,
    level: "insufficient",
    earlier_period: earlierPeriodLabel,
    earlier_sample: earlier.sample,
    earlier_top_key: earlier.top?.key ?? null,
    earlier_top_label: earlier.top?.label ?? null,
    earlier_top_share: earlier.top?.share ?? null,
    recent_period: recentPeriodLabel,
    recent_sample: recent.sample,
    recent_top_key: recent.top?.key ?? null,
    recent_top_label: recent.top?.label ?? null,
    recent_top_share: recent.top?.share ?? null,
    note: "",
  };

  if (!opts.dailyAvailable || matchedRows.length === 0) {
    drift.level = "insufficient";
    drift.note = "未找到可用的日线样本，暂不判断风格变化。";
  } else if (opts.summarySeat) {
    drift.level = "mixed";
    drift.note = "该席位为汇总通道（非单一营业部），不判断主导风格变化。";
  } else if (mixedReason === "retail_aggregation") {
    drift.level = "mixed";
    drift.note = "该席位为散户聚集/多账户汇总席位，风格混杂，不判断主导风格变化。";
  } else if (mixedReason === "dispersed") {
    drift.level = "mixed";
    drift.note = "该席位整体风格分散，不判断主导风格变化。";
  } else if (matchedBuy < SEAT_STYLE_DRIFT_MIN_TOTAL) {
    drift.level = "insufficient";
    drift.note = `买入样本仅 ${matchedBuy} 次，暂不判断风格变化。`;
  } else if (earlier.sample < SEAT_STYLE_DRIFT_MIN_EARLIER || recent.sample < SEAT_STYLE_DRIFT_MIN_RECENT) {
    drift.level = "insufficient";
    drift.note = `近期样本 ${recent.sample} 次（至少 ${SEAT_STYLE_DRIFT_MIN_RECENT}）、更早历史 ${earlier.sample} 次（至少 ${SEAT_STYLE_DRIFT_MIN_EARLIER}），样本不足，暂不判断风格变化。`;
  } else if (!earlier.top || !recent.top) {
    drift.level = "insufficient";
    drift.note = "样本不足，暂不判断风格变化。";
  } else if (earlier.top.key === recent.top.key) {
    const drop = (earlier.top.share ?? 0) - (recent.top.share ?? 0);
    if (drop >= 0.2) {
      drift.level = "warning";
      drift.note = `主导手法仍为「${recent.top.label}」，但集中度下降（更早 ${pctText(earlier.top.share)} → 近期 ${pctText(recent.top.share)}），`
        + "可能转向多手法并行，暂标为待观察。";
    } else {
      drift.level = "stable";
      drift.note = `近期（${recentPeriodLabel}）与更早历史（${earlierPeriodLabel}）均以「${recent.top.label}」为主`
        + `（近期 ${pctText(recent.top.share)} / 历史 ${pctText(earlier.top.share)}），未检测到主导手法切换。`;
    }
  } else {
    // 更早主导在近期的占比、近期次位占比（用于确认切换是否有足够区分度）
    const oldKeyRecentShare = recent.categories.find((c) => c.key === earlier.top!.key)?.share ?? 0;
    const recentSorted = [...recent.categories].sort((a, b) => b.count - a.count);
    const secondRecentShare = recentSorted[1]?.share ?? 0;
    const confirmed = (recent.top.share ?? 0) >= SEAT_STYLE_DRIFT_CONFIRM_NEW_SHARE
      && (earlier.top.share ?? 0) >= SEAT_STYLE_DRIFT_CONFIRM_OLD_SHARE
      && ((earlier.top.share ?? 0) - oldKeyRecentShare) >= SEAT_STYLE_DRIFT_CONFIRM_OLD_DROP
      && (secondRecentShare <= 0 || (recent.top.share ?? 0) >= secondRecentShare * 1.3);
    if (confirmed) {
      drift.detected = true;
      drift.level = "drift";
      drift.note = `风格变化：更早历史（${earlierPeriodLabel}）以「${earlier.top.label}」为主（${pctText(earlier.top.share)}），`
        + `近期（${recentPeriodLabel}）转为「${recent.top.label}」为主（${pctText(recent.top.share)}）；`
        + `样本：更早 ${earlier.sample} 次 / 近期 ${recent.sample} 次。`;
    } else {
      drift.level = "warning";
      drift.note = `主导手法有变化但暂未达确认阈值（更早 ${earlier.top.label} ${pctText(earlier.top.share)}，`
        + `近期 ${recent.top.label} ${pctText(recent.top.share)}，旧主导近期 ${pctText(oldKeyRecentShare)}）；`
        + `样本：更早 ${earlier.sample} 次 / 近期 ${recent.sample} 次，标为待确认。`;
    }
  }

  return {
    available: hasSample,
    period_granularity: granularity,
    period_span_months: granularityInfo.span_months,
    buy_style: buyStyle,
    sell_style: sellStyle,
    periods,
    drift,
  };
}

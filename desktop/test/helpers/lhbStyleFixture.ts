/** 席位风格界面 / AI 上下文测试共用夹具(与后端 lhb_seat.style 字段同形)。 */

const CATEGORY_DEFS: Array<[string, string]> = [
  ["first_board", "首板"],
  ["reversal_limit_up", "反包/弱转强"],
  ["one_to_two", "一进二"],
  ["two_to_three", "二进三"],
  ["high_board", "高标接力"],
  ["broken_board", "炸板/触板未封"],
  ["half_way", "半路/追涨"],
  ["dip", "低吸/其他"],
  ["deep_dip", "深水低吸/反核"],
];

function buckets(counts: number[]): Array<{ key: string; label: string; count: number; share: number }> {
  const total = counts.reduce((a, b) => a + b, 0);
  return CATEGORY_DEFS.map(([key, label], i) => {
    const count = counts[i] ?? 0;
    return { key, label, count, share: total > 0 ? Number((count / total).toFixed(4)) : 0 };
  });
}

const period2024H2 = {
  period: "2024H2", label: "2024 下半年", start_date: "2024-07-01", end_date: "2024-12-31",
  buy_sample: 2, categories: buckets([0, 0, 0, 0, 2, 0, 0, 0, 0]),
  top_key: "high_board", top_label: "高标接力", top_share: 1,
  next_day_sell_count: 0, next_day_sell_rate: 0,
};
const period2025H1 = {
  period: "2025H1", label: "2025 上半年", start_date: "2025-01-02", end_date: "2025-06-30",
  buy_sample: 10, categories: buckets([4, 0, 0, 0, 6, 0, 0, 0, 0]),
  top_key: "high_board", top_label: "高标接力", top_share: 0.6,
  next_day_sell_count: 2, next_day_sell_rate: 0.2,
};
const period2025H2 = {
  period: "2025H2", label: "2025 下半年", start_date: "2025-07-01", end_date: "2025-12-31",
  buy_sample: 10, categories: buckets([4, 0, 0, 0, 6, 0, 0, 0, 0]),
  top_key: "high_board", top_label: "高标接力", top_share: 0.6,
  next_day_sell_count: 3, next_day_sell_rate: 0.3,
};
const period2026H1 = {
  period: "2026H1", label: "2026 上半年", start_date: "2026-01-05", end_date: "2026-06-30",
  buy_sample: 10, categories: buckets([4, 0, 6, 0, 0, 0, 0, 0, 0]),
  top_key: "one_to_two", top_label: "一进二", top_share: 0.6,
  next_day_sell_count: 3, next_day_sell_rate: 0.3,
};
const period2026H2 = {
  period: "2026H2", label: "2026 下半年", start_date: "2026-07-01", end_date: "2026-12-30",
  buy_sample: 10, categories: buckets([8, 0, 2, 0, 0, 0, 0, 0, 0]),
  top_key: "first_board", top_label: "首板", top_share: 0.8,
  next_day_sell_count: 3, next_day_sell_rate: 0.3,
};

export const LHB_STYLE_FIXTURE = {
  buy_style: {
    available: true,
    sample: 20,
    unmatched: 2,
    sample_confidence: "medium",
    categories: buckets([8, 0, 5, 0, 2, 2, 1, 2, 0]),
    top_key: "first_board",
    top_label: "首板",
    top_share: 0.4,
    dominant_key: "first_board",
    dominant_label: "首板",
    dominant_share: 0.4,
    mixed: false,
    mixed_reason: null,
    tags: ["涨停日买入为主", "首板为主"],
    avg_limit_up_boards: 1.6,
    limit_up_share: 0.65,
    leader_share: 0.05,
    limit_up_shape_sample: 13,
    board_shapes: [
      { key: "one_word", label: "一字板", count: 3, share: 0.2308 },
      { key: "t_board", label: "T字板", count: 4, share: 0.3077 },
      { key: "turnover_board", label: "换手板", count: 6, share: 0.4615 },
    ],
    ditian_count: 1,
    ditian_share: 0.05,
    both_side_count: 3,
    both_side_share: 0.15,
    twenty_cm_share: 0.25,
    new_stock_share: 0.1,
    st_share: 0.02,
    note: "只统计单日榜；买入手法按日线计算；另有 2 条无日线未计入。",
  },
  sell_style: {
    available: true,
    sample: 15,
    unmatched: 1,
    buy_sample: 20,
    next_day_sell: { count: 6, rate: 0.3 },
    hold_buckets: [
      { key: "next_day", label: "次日卖出", count: 6, share: 0.3 },
      { key: "short", label: "2–5 个交易日", count: 5, share: 0.25 },
      { key: "swing", label: "6–20 个交易日", count: 3, share: 0.15 },
      { key: "unobserved", label: "20 日内未再上榜卖出", count: 6, share: 0.3 },
    ],
    observed_sample: 14,
    avg_hold_days: 3.2,
    median_hold_days: 2,
    sell_day_buckets: [
      { key: "limit_up", label: "涨停日卖出", count: 4, share: 0.2667 },
      { key: "up", label: "上涨日卖出（未涨停）", count: 3, share: 0.2 },
      { key: "down", label: "下跌日卖出（-5%~0）", count: 2, share: 0.1333 },
      { key: "deep_down", label: "大跌/跌停日卖出（≤-5%）", count: 4, share: 0.2667 },
      { key: "flat", label: "平盘卖出", count: 2, share: 0.1333 },
      { key: "unknown", label: "涨跌幅缺失", count: 0, share: 0 },
    ],
    tags: ["次日兑现倾向较高", "短线快进快出"],
    note: "只统计单日榜；持有节奏只统计买入后同一股票再次上榜卖出；未上榜卖出不可见。",
  },
  periods: [period2024H2, period2025H1, period2025H2, period2026H1, period2026H2],
  drift: {
    detected: true,
    level: "drift",
    earlier_period: "2024H2–2025H2",
    earlier_sample: 22,
    earlier_top_key: "high_board",
    earlier_top_label: "高标接力",
    earlier_top_share: 0.6364,
    recent_period: "2026H1–2026H2",
    recent_sample: 20,
    recent_top_key: "first_board",
    recent_top_label: "首板",
    recent_top_share: 0.6,
    note: "风格变化：更早历史（2024H2–2025H2）以「高标接力」为主（63.6%），近期（2026H1–2026H2）转为「首板」为主（60.0%）；样本：更早 22 次 / 近期 20 次。",
  },
  period_granularity: "half_year",
  period_span_months: 24,
};

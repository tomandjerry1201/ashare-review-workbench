/**
 * 席位风格纯函数测试(不读真实库):
 * - 买入手法 8 类边界(首板/反包/一进二/高标/触板未封/半路/低吸/深水·反核·地天);
 * - 单日榜 + 净买入/净卖出事件口径、样本门槛与可信度分级;
 * - 涨停板型(一字/T字/换手)与 20cm/次新/ST/双向榜/地天板属性;
 * - 卖出节奏:买入榜→下一次卖出榜间隔、可见次日卖出率、卖出日状态(含大跌跌停);
 * - 自适应分段(半年/季度)与风格变化级别(确认/待确认/稳定/混杂/样本不足);
 * - 缺失:缺日线、未匹配计数不补 0。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SEAT_STYLE_BOARD_SHAPE_DEFS,
  SEAT_STYLE_CATEGORY_DEFS,
  buildSeatStyleAnalysis,
  chooseSeatStylePeriodGranularity,
  classifySeatBoardShape,
  classifySeatStyleRow,
  seatStyleGranularityLabel,
  seatStylePeriodLabel,
  seatStylePeriodOf,
  seatStyleSampleConfidence,
  type SeatStyleRow,
} from "../src/finance/lhb/seat_style.ts";

const FIELDS: Omit<SeatStyleRow, "trade_date" | "code" | "seq"> = {
  buy_amount: 1000,
  sell_amount: 0,
  has_buy_side: true,
  has_sell_side: false,
  has_daily: true,
  pct_chg: 0,
  pre_close: null,
  open: null,
  high: 0,
  low: null,
  limit_up_price: 0,
  limit_down_price: 0,
  limit_up_flag: 0,
  limit_down_flag: 0,
  board_type: "主板",
  list_date: null,
  is_st: 0,
  boards: 0,
  max_boards: 0,
  prev_lu_gap: null,
  prev_pct_chg: null,
  prev_high: null,
  prev_limit_up_price: null,
  prev_limit_up_flag: 0,
};

function row(over: Partial<SeatStyleRow> & Pick<SeatStyleRow, "trade_date" | "code" | "seq">): SeatStyleRow {
  const base = { ...FIELDS, ...over };
  // 未显式指定榜单标志时，按金额推断；显式指定则保留(用于测净额/双向榜)
  if (over.has_buy_side === undefined) base.has_buy_side = base.buy_amount > 0;
  if (over.has_sell_side === undefined) base.has_sell_side = base.sell_amount > 0;
  return base;
}

function limitUp(seq: number, date: string, code: string, boards: number, over: Partial<SeatStyleRow> = {}): SeatStyleRow {
  return row({
    trade_date: date, code, seq, pct_chg: 10, high: 10, limit_up_price: 10, limit_up_flag: 1,
    boards, max_boards: boards, ...over,
  });
}

const OPTS = { seatName: "示例证券股份有限公司甲营业部", summarySeat: false, dailyAvailable: true };

test("classifySeatStyleRow:首板/反包/一进二/高标/触板未封/半路/低吸/深水 边界", () => {
  // 首板
  assert.equal(classifySeatStyleRow({ limit_up_flag: 1, limit_down_flag: 0, boards: 1, pct_chg: 10, pre_close: 9, high: 10, low: 9, limit_up_price: 10, limit_down_price: 8, prev_lu_gap: null, prev_high: 9, prev_limit_up_price: 10, prev_limit_up_flag: 0 }), "first_board");
  // 断板反包（boards=1, 前一次涨停在 2 个交易日前）
  assert.equal(classifySeatStyleRow({ limit_up_flag: 1, limit_down_flag: 0, boards: 1, pct_chg: 10, pre_close: 9, high: 10, low: 9, limit_up_price: 10, limit_down_price: 8, prev_lu_gap: 2, prev_high: 9, prev_limit_up_price: 10, prev_limit_up_flag: 0 }), "reversal_limit_up");
  // 昨日炸板反包（前一次涨停较远，但昨日最高触及涨停价未封）
  assert.equal(classifySeatStyleRow({ limit_up_flag: 1, limit_down_flag: 0, boards: 1, pct_chg: 10, pre_close: 9, high: 10, low: 9, limit_up_price: 10, limit_down_price: 8, prev_lu_gap: 20, prev_high: 9, prev_limit_up_price: 9, prev_limit_up_flag: 0 }), "reversal_limit_up");
  // 前一次涨停超过 6 个交易日且昨日未触板 -> 仍算首板
  assert.equal(classifySeatStyleRow({ limit_up_flag: 1, limit_down_flag: 0, boards: 1, pct_chg: 10, pre_close: 9, high: 10, low: 9, limit_up_price: 10, limit_down_price: 8, prev_lu_gap: 7, prev_high: 8, prev_limit_up_price: 9, prev_limit_up_flag: 0 }), "first_board");
  assert.equal(classifySeatStyleRow({ limit_up_flag: 1, limit_down_flag: 0, boards: 2, pct_chg: 10, pre_close: 9, high: 10, low: 9, limit_up_price: 10, limit_down_price: 8, prev_lu_gap: 1, prev_high: 9, prev_limit_up_price: 9, prev_limit_up_flag: 1 }), "one_to_two");
  assert.equal(classifySeatStyleRow({ limit_up_flag: 1, limit_down_flag: 0, boards: 3, pct_chg: 10, pre_close: 9, high: 10, low: 9, limit_up_price: 10, limit_down_price: 8, prev_lu_gap: 1, prev_high: 9, prev_limit_up_price: 9, prev_limit_up_flag: 1 }), "two_to_three");
  assert.equal(classifySeatStyleRow({ limit_up_flag: 1, limit_down_flag: 0, boards: 4, pct_chg: 10, pre_close: 9, high: 10, low: 9, limit_up_price: 10, limit_down_price: 8, prev_lu_gap: 1, prev_high: 9, prev_limit_up_price: 9, prev_limit_up_flag: 1 }), "high_board");
  assert.equal(classifySeatStyleRow({ limit_up_flag: 1, limit_down_flag: 0, boards: 5, pct_chg: 10, pre_close: 9, high: 10, low: 9, limit_up_price: 10, limit_down_price: 8, prev_lu_gap: 1, prev_high: 9, prev_limit_up_price: 9, prev_limit_up_flag: 1 }), "high_board");
  // 触板未封（含天地板：最高触涨停、收盘跌停）
  assert.equal(classifySeatStyleRow({ limit_up_flag: 0, limit_down_flag: 0, boards: 0, pct_chg: 3, pre_close: 9, high: 10 - 1e-9, low: 9, limit_up_price: 10, limit_down_price: 8, prev_lu_gap: null, prev_high: null, prev_limit_up_price: null, prev_limit_up_flag: 0 }), "broken_board");
  assert.equal(classifySeatStyleRow({ limit_up_flag: 0, limit_down_flag: 1, boards: 0, pct_chg: -10, pre_close: 10, high: 10, low: 9, limit_up_price: 10, limit_down_price: 9, prev_lu_gap: null, prev_high: null, prev_limit_up_price: null, prev_limit_up_flag: 0 }), "broken_board");
  // 深水：跌停/触跌停（含地天板，close=涨停）、跌幅 <=-5%、盘中最低较前收 <=-5%
  assert.equal(classifySeatStyleRow({ limit_up_flag: 1, limit_down_flag: 0, boards: 1, pct_chg: 10, pre_close: 10, high: 11, low: 9, limit_up_price: 11, limit_down_price: 9, prev_lu_gap: null, prev_high: null, prev_limit_up_price: null, prev_limit_up_flag: 0 }), "deep_dip");
  assert.equal(classifySeatStyleRow({ limit_up_flag: 0, limit_down_flag: 0, boards: 0, pct_chg: -5, pre_close: 10, high: 10, low: 9.4, limit_up_price: 11, limit_down_price: 9, prev_lu_gap: null, prev_high: null, prev_limit_up_price: null, prev_limit_up_flag: 0 }), "deep_dip");
  assert.equal(classifySeatStyleRow({ limit_up_flag: 0, limit_down_flag: 0, boards: 0, pct_chg: 1, pre_close: 10, high: 10, low: 9.5, limit_up_price: 11, limit_down_price: 9, prev_lu_gap: null, prev_high: null, prev_limit_up_price: null, prev_limit_up_flag: 0 }), "deep_dip");
  // 半路/追涨阈值 3%；低吸/其他 <3%
  assert.equal(classifySeatStyleRow({ limit_up_flag: 0, limit_down_flag: 0, boards: 0, pct_chg: 3, pre_close: 10, high: 10.4, low: 9.8, limit_up_price: 11, limit_down_price: 9, prev_lu_gap: null, prev_high: null, prev_limit_up_price: null, prev_limit_up_flag: 0 }), "half_way");
  assert.equal(classifySeatStyleRow({ limit_up_flag: 0, limit_down_flag: 0, boards: 0, pct_chg: 2.99, pre_close: 10, high: 10.4, low: 9.8, limit_up_price: 11, limit_down_price: 9, prev_lu_gap: null, prev_high: null, prev_limit_up_price: null, prev_limit_up_flag: 0 }), "dip");
});

test("classifySeatBoardShape:一字/T字/换手;缺 open/low 返回 null", () => {
  assert.equal(classifySeatBoardShape({ limit_up_flag: 1, open: 10, low: 10, limit_up_price: 10 }), "one_word");
  assert.equal(classifySeatBoardShape({ limit_up_flag: 1, open: 10, low: 9.8, limit_up_price: 10 }), "t_board");
  assert.equal(classifySeatBoardShape({ limit_up_flag: 1, open: 9.5, low: 9.2, limit_up_price: 10 }), "turnover_board");
  assert.equal(classifySeatBoardShape({ limit_up_flag: 0, open: 9.5, low: 9.2, limit_up_price: 10 }), null);
  assert.equal(classifySeatBoardShape({ limit_up_flag: 1, open: null, low: 9.2, limit_up_price: 10 }), null);
  assert.deepEqual(SEAT_STYLE_BOARD_SHAPE_DEFS.map((d) => d.key), ["one_word", "t_board", "turnover_board"]);
});

test("样本可信度分级与分段粒度选择", () => {
  assert.equal(seatStyleSampleConfidence(0), "insufficient");
  assert.equal(seatStyleSampleConfidence(9), "insufficient");
  assert.equal(seatStyleSampleConfidence(10), "low");
  assert.equal(seatStyleSampleConfidence(19), "low");
  assert.equal(seatStyleSampleConfidence(20), "medium");
  assert.equal(seatStyleSampleConfidence(49), "medium");
  assert.equal(seatStyleSampleConfidence(50), "medium_high");
  assert.equal(seatStyleSampleConfidence(99), "medium_high");
  assert.equal(seatStyleSampleConfidence(100), "high");

  // 5 个月跨度 -> 半年(通常 1-2 段)
  assert.deepEqual(chooseSeatStylePeriodGranularity(["2026-03-02", "2026-07-31"]), { granularity: "half_year", span_months: 5 });
  // 12 个月、4 个季度各 15 个样本 -> 季度
  const dense: string[] = [];
  for (const month of ["01", "04", "07", "10"]) {
    for (let i = 0; i < 15; i++) dense.push(`2026-${month}-${String((i % 20) + 1).padStart(2, "0")}`);
  }
  assert.deepEqual(chooseSeatStylePeriodGranularity(dense), { granularity: "quarter", span_months: 10 });
  // 12 个月但每季只有 5 个样本 -> 退回半年
  assert.equal(chooseSeatStylePeriodGranularity(dense.filter((_, i) => i % 3 === 0)).granularity, "half_year");
  // 6 年以上长历史 -> 半年
  assert.deepEqual(chooseSeatStylePeriodGranularity(["2020-01-02", "2026-12-30"]), { granularity: "half_year", span_months: 84 });
  assert.equal(seatStyleGranularityLabel("quarter"), "季度");
  assert.equal(seatStylePeriodOf("2026-05-06", "quarter"), "2026Q2");
  assert.equal(seatStylePeriodLabel("2026Q2", "quarter"), "2026年二季度");
  assert.equal(seatStylePeriodLabel("2026-05", "month"), "2026年5月");
  assert.equal(seatStylePeriodLabel("2026H2", "half_year"), "2026 下半年");
});

test("单日榜/净买卖事件口径:净卖出的买榜行不计买入、净买入的卖榜行不计卖出;无日线计入 unmatched", () => {
  const rows: SeatStyleRow[] = [
    // 正常净买入(计入):首板
    limitUp(1, "2026-03-02", "000001", 1),
    // 买榜但净卖出(不计买入;若上卖榜则计卖出)
    row({ trade_date: "2026-03-03", code: "000002", seq: 2, buy_amount: 100, sell_amount: 900, has_buy_side: true, has_sell_side: true, pct_chg: -5, pre_close: 10, high: 10, low: 9.4, limit_up_price: 11, limit_down_price: 9 }),
    // 卖榜且净卖出(计卖出)
    row({ trade_date: "2026-03-03", code: "000003", seq: 3, buy_amount: 100, sell_amount: 500, has_buy_side: false, has_sell_side: true, pct_chg: -6, pre_close: 10, high: 10, low: 9.4, limit_up_price: 11, limit_down_price: 9 }),
    // 净买入但不在买入榜(不计)
    row({ trade_date: "2026-03-04", code: "000004", seq: 4, buy_amount: 500, sell_amount: 100, has_buy_side: false, has_sell_side: true }),
    // 无日线的净买入买入榜记录(计 unmatched)
    limitUp(5, "2026-03-05", "920001", 1, { has_daily: false }),
    // 无日线的净卖出卖出榜记录(计卖出 unmatched)
    row({ trade_date: "2026-03-05", code: "920002", seq: 6, buy_amount: 0, sell_amount: 500, has_buy_side: false, has_sell_side: true, has_daily: false }),
  ];
  const out = buildSeatStyleAnalysis(rows, OPTS);
  assert.equal(out.buy_style.sample, 1);
  assert.equal(out.buy_style.unmatched, 1);
  assert.equal(out.sell_style.sample, 2, "03-03 000002 净卖 + 03-03 000003 净卖；000004 净买不计卖出");
  assert.ok(out.buy_style.note.includes("另有 1 条单日榜买入记录无日线数据"));
  assert.ok(out.sell_style.note.includes("另有 1 条单日榜卖出记录无日线数据"));
});

test("买入手法 8 类分布、板型与属性(一字/T字/换手、双向榜、20cm、次新、ST、地天板)与标签", () => {
  const rows: SeatStyleRow[] = [
    // 20 个净买入事件：首板 8、反包 3、一进二 2、高标 2、触板未封 2、半路 1、低吸 1、深水 1
    ...Array.from({ length: 8 }, (_, i) => limitUp(i + 1, "2026-03-02", `00010${i}`, 1, {
      open: 10, low: 10, limit_up_price: 10, max_boards: 4, // 一字板
    })),
    ...Array.from({ length: 3 }, (_, i) => limitUp(i + 10, "2026-03-03", `00011${i}`, 1, {
      open: 10, low: 9.8, limit_up_price: 10, max_boards: 4, prev_lu_gap: 3, // T字板反包
    })),
    ...Array.from({ length: 2 }, (_, i) => limitUp(i + 20, "2026-03-04", `00012${i}`, 2, {
      open: 9.5, low: 9.2, limit_up_price: 10, max_boards: 4, // 换手板
    })),
    ...Array.from({ length: 2 }, (_, i) => limitUp(i + 30, "2026-03-05", `00013${i}`, 4, {
      open: 9.5, low: 9.2, limit_up_price: 10, max_boards: 4,
    })),
    // 触板未封 2（一只天地板：high=limit_up, limit_down_flag=1）
    row({ trade_date: "2026-03-06", code: "000140", seq: 40, pct_chg: 2, pre_close: 10, high: 10, low: 9.5, limit_up_price: 10, limit_down_price: 9 }),
    row({ trade_date: "2026-03-06", code: "000141", seq: 41, pct_chg: -10, pre_close: 10, high: 10, low: 9, limit_up_price: 10, limit_down_price: 9, limit_down_flag: 1 }),
    // 半路 1
    row({ trade_date: "2026-03-09", code: "000150", seq: 42, pct_chg: 4, pre_close: 10, high: 10.4, low: 9.8, limit_up_price: 11, limit_down_price: 9 }),
    // 低吸/其他 1
    row({ trade_date: "2026-03-09", code: "000160", seq: 43, pct_chg: 1, pre_close: 10, high: 10.2, low: 9.9, limit_up_price: 11, limit_down_price: 9 }),
    // 深水 1：地天板（low=limit_down, close=limit_up），且带 20cm/次新/ST/双向榜
    row({
      trade_date: "2026-03-10", code: "300001", seq: 44, pct_chg: 20, pre_close: 10, high: 12, low: 8,
      limit_up_price: 12, limit_down_price: 8, limit_up_flag: 1, boards: 1, max_boards: 1,
      board_type: "创业板", list_date: "2025-12-01", is_st: 1,
      has_sell_side: true, sell_amount: 200, buy_amount: 1000, // 净买但同日上卖榜
    }),
  ];
  const out = buildSeatStyleAnalysis(rows, OPTS);
  const b = out.buy_style;
  assert.equal(b.sample, 20);
  assert.equal(b.sample_confidence, "medium");
  assert.equal(b.unmatched, 0);
  assert.deepEqual(SEAT_STYLE_CATEGORY_DEFS.map((d) => d.key), [
    "first_board", "reversal_limit_up", "one_to_two", "two_to_three", "high_board",
    "broken_board", "half_way", "dip", "deep_dip",
  ]);
  const counts = Object.fromEntries(b.categories.map((c) => [c.key, c.count]));
  assert.deepEqual(counts, {
    first_board: 8, reversal_limit_up: 3, one_to_two: 2, two_to_three: 0, high_board: 2,
    broken_board: 2, half_way: 1, dip: 1, deep_dip: 1,
  });
  assert.equal(b.top_key, "first_board");
  assert.equal(b.top_share, 0.4);
  assert.equal(b.dominant_key, "first_board");
  assert.equal(b.dominant_share, 0.4);
  assert.equal(b.mixed, false);
  assert.ok(b.tags.includes("涨停日买入为主"));
  assert.ok(b.tags.includes("首板为主"));
  assert.equal(b.limit_up_share, 0.8);
  assert.equal(b.limit_up_shape_sample, 15, "15 个涨停买入带 open/low");
  // 一字 8、T字 3、换手 4(2 二板 + 2 高标)
  assert.deepEqual(b.board_shapes.map((s) => [s.key, s.count]), [["one_word", 8], ["t_board", 3], ["turnover_board", 4]]);
  assert.equal(b.both_side_count, 1);
  assert.equal(b.both_side_share, 0.05);
  assert.equal(b.twenty_cm_share, 0.05);
  assert.equal(b.new_stock_share, 1, "只有地天板行有 list_date 且在 365 天内;分母为有上市日期的样本 1");
  assert.equal(b.st_share, 0.05);
  assert.equal(b.ditian_count, 1);
  assert.equal(b.ditian_share, 0.05);
  assert.equal(b.leader_share, 0.1, "两只 4 板均等于当日最高板 4");
  // 稀有标签命中数不足 10 不贴
  assert.ok(!b.tags.includes("有地天板参与"));
  assert.ok(!b.tags.includes("20cm偏多"));
  assert.ok(!b.tags.includes("ST股为主"));
});

test("样本门槛:<10 不推风格;10-19 仅观察;拉萨/互联网与汇总通道标记混杂", () => {
  const few = Array.from({ length: 9 }, (_, i) => limitUp(i + 1, "2026-03-02", `00020${i}`, 1));
  const outFew = buildSeatStyleAnalysis(few, OPTS);
  assert.equal(outFew.buy_style.sample_confidence, "insufficient");
  assert.equal(outFew.buy_style.dominant_key, null);
  assert.deepEqual(outFew.buy_style.tags, ["样本不足（<10 次），不归纳风格"]);
  assert.equal(outFew.drift.level, "insufficient");

  const mid = Array.from({ length: 12 }, (_, i) => limitUp(i + 1, "2026-03-02", `00021${i}`, 1));
  const outMid = buildSeatStyleAnalysis(mid, OPTS);
  assert.equal(outMid.buy_style.sample_confidence, "low");
  assert.equal(outMid.buy_style.dominant_key, null);
  assert.deepEqual(outMid.buy_style.tags, ["样本有限（10–19 次，仅供参考）"]);
  assert.equal(outMid.sell_style.tags[0], "样本有限（10–19 次，仅供参考）");

  const many = Array.from({ length: 20 }, (_, i) => limitUp(i + 1, "2026-03-02", `00022${i}`, 1));
  const retail = buildSeatStyleAnalysis(many, { ...OPTS, seatName: "东方财富证券股份有限公司拉萨团结路第二证券营业部" });
  assert.equal(retail.buy_style.mixed, true);
  assert.equal(retail.buy_style.mixed_reason, "retail_aggregation");
  assert.equal(retail.buy_style.dominant_key, null);
  assert.ok(retail.buy_style.tags.includes("散户聚集席位（多账户汇总）"));
  assert.ok(retail.buy_style.tags.includes("风格混杂（无单一主导）"));
  assert.equal(retail.drift.level, "mixed");

  const internet = buildSeatStyleAnalysis(many, { ...OPTS, seatName: "国信证券股份有限公司浙江互联网分公司" });
  assert.equal(internet.buy_style.mixed_reason, "retail_aggregation");

  const summary = buildSeatStyleAnalysis(many, { ...OPTS, summarySeat: true });
  assert.equal(summary.buy_style.mixed, true);
  assert.equal(summary.buy_style.mixed_reason, "summary_channel");
  assert.deepEqual(summary.buy_style.tags, ["汇总通道（非单一营业部）"]);
  assert.equal(summary.buy_style.dominant_key, null);
  assert.equal(summary.drift.level, "mixed");
});

test("分散判定:首位低且打板/低吸都不突出;低吸占比高不误伤为分散", () => {
  // 24 个样本分布 6 类各 4 个(首板/一进二/高标/触板/半路/低吸)，涨停占比 50%<65，低吸占比 33%<50 -> 分散
  const cats = ["first", "one2two", "high", "broken", "half", "dip"] as const;
  const dispersed: SeatStyleRow[] = [];
  for (let i = 0; i < 24; i++) {
    const cat = cats[i % 6]!;
    const code = `0003${String(i).padStart(2, "0")}`;
    if (cat === "first") dispersed.push(limitUp(i + 1, "2026-03-02", code, 1));
    else if (cat === "one2two") dispersed.push(limitUp(i + 1, "2026-03-02", code, 2));
    else if (cat === "high") dispersed.push(limitUp(i + 1, "2026-03-02", code, 3));
    else if (cat === "broken") dispersed.push(row({ trade_date: "2026-03-02", code, seq: i + 1, pct_chg: 2, pre_close: 10, high: 10, low: 9.5, limit_up_price: 10, limit_down_price: 9 }));
    else if (cat === "half") dispersed.push(row({ trade_date: "2026-03-02", code, seq: i + 1, pct_chg: 4, pre_close: 10, high: 10.4, low: 9.8, limit_up_price: 11, limit_down_price: 9 }));
    else dispersed.push(row({ trade_date: "2026-03-02", code, seq: i + 1, pct_chg: 1, pre_close: 10, high: 10.2, low: 9.9, limit_up_price: 11, limit_down_price: 9 }));
  }
  const out = buildSeatStyleAnalysis(dispersed, OPTS);
  assert.equal(out.buy_style.mixed, true);
  assert.equal(out.buy_style.mixed_reason, "dispersed");
  assert.equal(out.buy_style.dominant_key, null);
  assert.ok(out.buy_style.tags.includes("风格分散（无明显主导）"));
  assert.equal(out.drift.level, "mixed");

  // 低吸+深水占比 60%：即使首位只有 25%，也应标“低吸为主”而不是分散
  const lowAbsorb: SeatStyleRow[] = [];
  for (let i = 0; i < 20; i++) {
    const code = `0004${String(i).padStart(2, "0")}`;
    if (i < 5) lowAbsorb.push(limitUp(i + 1, "2026-03-02", code, 1));
    else if (i < 11) lowAbsorb.push(row({ trade_date: "2026-03-02", code, seq: i + 1, pct_chg: -1, pre_close: 10, high: 10, low: 9.8, limit_up_price: 11, limit_down_price: 9 }));
    else if (i < 17) lowAbsorb.push(row({ trade_date: "2026-03-02", code, seq: i + 1, pct_chg: -6, pre_close: 10, high: 10, low: 9.4, limit_up_price: 11, limit_down_price: 9.2 }));
    else lowAbsorb.push(row({ trade_date: "2026-03-02", code, seq: i + 1, pct_chg: 4, pre_close: 10, high: 10.4, low: 9.8, limit_up_price: 11, limit_down_price: 9 }));
  }
  const outLow = buildSeatStyleAnalysis(lowAbsorb, OPTS);
  assert.equal(outLow.buy_style.mixed, false);
  assert.ok(outLow.buy_style.tags.includes("低吸为主"));
});

test("卖出节奏:买入榜净买→下一次卖出榜净卖的间隔、可见次日卖出率与卖出日状态(含大跌/跌停)", () => {
  // 4 个买入事件(净买)：000001 次日卖；000002 第 5 日卖；000003 第 14 日卖；000004 无后续卖
  // 卖出事件另加 000005 平盘、000006 未知；000002 第 5 日同时买 50 卖 500 为净卖(非买入事件)
  const rows: SeatStyleRow[] = [
    limitUp(1, "2026-03-02", "000001", 1),
    limitUp(1, "2026-03-02", "000002", 1),
    limitUp(1, "2026-03-02", "000003", 1),
    limitUp(1, "2026-03-02", "000004", 1),
    row({ trade_date: "2026-03-03", code: "000001", seq: 2, buy_amount: 0, sell_amount: 500, has_buy_side: false, has_sell_side: true, pct_chg: 4, pre_close: 10, high: 10.5, low: 9.8, limit_up_price: 11, limit_down_price: 9 }),
    row({ trade_date: "2026-03-09", code: "000002", seq: 6, buy_amount: 50, sell_amount: 500, has_buy_side: true, has_sell_side: true, pct_chg: 10, pre_close: 10, high: 11, low: 10, limit_up_price: 11, limit_down_price: 9, limit_up_flag: 1 }),
    row({ trade_date: "2026-03-17", code: "000003", seq: 15, buy_amount: 0, sell_amount: 500, has_buy_side: false, has_sell_side: true, pct_chg: -6, pre_close: 10, high: 10, low: 9.4, limit_up_price: 11, limit_down_price: 9 }),
    row({ trade_date: "2026-03-09", code: "000005", seq: 6, buy_amount: 0, sell_amount: 100, has_buy_side: false, has_sell_side: true, pct_chg: 0, pre_close: 10, high: 10, low: 10, limit_up_price: 11, limit_down_price: 9 }),
    row({ trade_date: "2026-03-09", code: "000006", seq: 6, buy_amount: 0, sell_amount: 100, has_buy_side: false, has_sell_side: true, pct_chg: null, pre_close: 10, high: 10, low: 9.8, limit_up_price: 11, limit_down_price: 9 }),
  ];
  const out = buildSeatStyleAnalysis(rows, OPTS);
  const s = out.sell_style;
  assert.equal(s.buy_sample, 4);
  assert.equal(s.sample, 5);
  // 000001 gap=1 次日；000002 gap=5 → short；000003 gap=14 → swing；000004 unobserved
  assert.deepEqual(s.next_day_sell, { count: 1, rate: 0.25 });
  const hold = Object.fromEntries(s.hold_buckets.map((b) => [b.key, b.count]));
  assert.deepEqual(hold, { next_day: 1, short: 1, swing: 1, unobserved: 1 });
  assert.equal(s.observed_sample, 3);
  assert.equal(s.avg_hold_days, 6.67);
  assert.equal(s.median_hold_days, 5);
  const sd = Object.fromEntries(s.sell_day_buckets.map((b) => [b.key, b.count]));
  // 卖出样本:000001 up、000002 limit_up、000003 deep_down、000005 flat、000006 unknown
  assert.deepEqual(sd, { limit_up: 1, up: 1, down: 0, deep_down: 1, flat: 1, unknown: 1 });
  assert.ok(s.note.includes("只统计单日榜"));
  assert.ok(s.note.includes("未上榜的卖出不可见"));
  assert.ok(s.note.includes("下界"));
});

test("卖出节奏:次日兑现标签与大跌/跌停日卖出标签", () => {
  const rows: SeatStyleRow[] = [];
  // 20 个买入(净买):8 个次日净卖(40% >= 25%),其中 3 个涨停日卖、5 个下跌日卖;另 4 个第 3 日下跌卖
  for (let i = 0; i < 20; i++) {
    const code = `0005${String(i).padStart(2, "0")}`;
    rows.push(limitUp(1, "2026-03-02", code, 1));
    if (i < 8) {
      rows.push(row({
        trade_date: "2026-03-03", code, seq: 2, buy_amount: 0, sell_amount: 100, has_buy_side: false, has_sell_side: true,
        pct_chg: i < 3 ? 10 : -2, pre_close: 10, high: i < 3 ? 11 : 10, low: i < 3 ? 10 : 9.7,
        limit_up_price: 11, limit_down_price: 9, limit_up_flag: i < 3 ? 1 : 0,
      }));
    } else if (i < 12) {
      rows.push(row({ trade_date: "2026-03-04", code, seq: 3, buy_amount: 0, sell_amount: 100, has_buy_side: false, has_sell_side: true, pct_chg: -2, pre_close: 10, high: 10, low: 9.7, limit_up_price: 11, limit_down_price: 9 }));
    }
  }
  const out = buildSeatStyleAnalysis(rows, OPTS);
  const s = out.sell_style;
  assert.equal(s.next_day_sell.count, 8);
  assert.equal(s.next_day_sell.rate, 0.4);
  assert.equal(s.sample, 12);
  assert.ok(s.tags.includes("次日兑现倾向较高"));
  assert.ok(s.tags.includes("短线快进快出"));
  // 12 笔卖出里涨停 3(25%<45)、deep_down 0
  assert.ok(s.tags.includes("偏弱势卖出"));
  assert.ok(!s.tags.includes("大跌/跌停日卖出较多"));
  assert.ok(!s.tags.includes("涨停日卖出占比高"));
});

test("分阶段与风格变化:更早首板 -> 近期高标确认切换;未达阈值给 warning;一致给 stable", () => {
  const rows: SeatStyleRow[] = [];
  let seq = 1;
  // 更早：2024H1+2024H2+2025H1+2025H2 共 20 个首板(各 5 个)
  for (const y of ["2024", "2024", "2025", "2025"]) {
    const half = seq % 2 === 1 ? "03" : "09";
    for (let i = 0; i < 5; i++) {
      rows.push(limitUp(seq++, `${y}-${half}-${String(i + 1).padStart(2, "0")}`, `0006${String(seq).padStart(2, "0")}`, 1, { max_boards: 1 }));
    }
  }
  // 近期：2026H1+2026H2 共 20 个高标(4 板)，各 10 个
  for (let i = 0; i < 20; i++) {
    const half = i < 10 ? "03" : "09";
    rows.push(limitUp(seq++, `2026-${half}-${String((i % 10) + 1).padStart(2, "0")}`, `0007${String(i).padStart(2, "0")}`, 4, { max_boards: 4 }));
  }
  // 跨度 2024-03..2026-09 = 31 个月，各季度样本稀疏(<15) -> 半年粒度
  const out = buildSeatStyleAnalysis(rows, OPTS);
  assert.equal(out.period_granularity, "half_year");
  assert.equal(out.period_span_months, 31);
  assert.deepEqual(out.periods.map((p) => p.period), ["2024H1", "2024H2", "2025H1", "2025H2", "2026H1", "2026H2"]);
  assert.equal(out.periods[0]!.label, "2024 上半年");
  assert.equal(out.drift.level, "drift");
  assert.equal(out.drift.detected, true);
  assert.equal(out.drift.earlier_period, "2024H1–2025H2");
  assert.equal(out.drift.recent_period, "2026H1–2026H2");
  assert.equal(out.drift.earlier_sample, 20);
  assert.equal(out.drift.recent_sample, 20);
  assert.equal(out.drift.earlier_top_key, "first_board");
  assert.equal(out.drift.recent_top_key, "high_board");
  assert.ok(out.drift.note.includes("风格变化：更早历史（2024H1–2025H2）以「首板」为主"));
  assert.ok(out.drift.note.includes("近期（2026H1–2026H2）转为「高标接力」为主"));

  // 近期全部改首板 -> 主导一致 stable
  const stableRows = rows.map((r) => (r.trade_date >= "2026-01-01" ? { ...r, boards: 1, max_boards: 1 } : r));
  const stable = buildSeatStyleAnalysis(stableRows, OPTS);
  assert.equal(stable.drift.level, "stable");
  assert.equal(stable.drift.detected, false);
  assert.ok(stable.drift.note.includes("未检测到主导手法切换"));

  // 近期样本不足(<15 或更早 <20) -> insufficient
  const fewRecent = buildSeatStyleAnalysis(rows.filter((r) => r.trade_date < "2026-07-01"), OPTS);
  assert.equal(fewRecent.drift.level, "insufficient");
  assert.ok(fewRecent.drift.note.includes("样本不足"));

  // 近期高标只占 35%（7/20）+ 7 个低吸 + 6 个首板：有新主导但未达确认阈值(>=40%) -> warning
  const warningRows: SeatStyleRow[] = [];
  let wseq = 1;
  for (let i = 0; i < 20; i++) {
    warningRows.push(limitUp(wseq++, `2024-${i < 10 ? "03" : "09"}-${String((i % 10) + 1).padStart(2, "0")}`, `0008${String(i).padStart(2, "0")}`, 1));
  }
  for (let i = 0; i < 20; i++) {
    const half = i < 10 ? "03" : "09";
    const date = `2025-${half}-${String((i % 10) + 1).padStart(2, "0")}`;
    const code = `0009${String(i).padStart(2, "0")}`;
    if (i < 7) warningRows.push(limitUp(wseq++, date, code, 4, { max_boards: 4 }));
    else if (i < 14) warningRows.push(row({ trade_date: date, code, seq: wseq++, pct_chg: -1, pre_close: 10, high: 10, low: 9.8, limit_up_price: 11, limit_down_price: 9 }));
    else warningRows.push(limitUp(wseq++, date, code, 1));
  }
  const warning = buildSeatStyleAnalysis(warningRows, OPTS);
  assert.equal(warning.period_granularity, "half_year");
  assert.equal(warning.drift.level, "warning");
  assert.equal(warning.drift.detected, false);
  assert.ok(warning.drift.note.includes("待确认"));
});

test("缺日线与空样本:available=false、note 说明原因,不伪造主导", () => {
  const noDaily = buildSeatStyleAnalysis([], { ...OPTS, dailyAvailable: false });
  assert.equal(noDaily.available, false);
  assert.equal(noDaily.buy_style.available, false);
  assert.equal(noDaily.buy_style.sample, 0);
  assert.equal(noDaily.buy_style.dominant_key, null);
  assert.equal(noDaily.buy_style.sample_confidence, "insufficient");
  assert.ok(noDaily.buy_style.note.includes("未找到日线表 daily"));
  assert.equal(noDaily.sell_style.next_day_sell.rate, null);
  assert.ok(noDaily.sell_style.note.includes("未找到日线表 daily"));
  assert.deepEqual(noDaily.periods, []);
  assert.equal(noDaily.period_granularity, "half_year");
  assert.equal(noDaily.period_span_months, null);
  assert.equal(noDaily.drift.detected, false);
  assert.equal(noDaily.drift.level, "insufficient");
  assert.ok(noDaily.drift.note.includes("未找到可用的日线样本"));

  const noMatch = buildSeatStyleAnalysis([], { ...OPTS, dailyAvailable: true });
  assert.equal(noMatch.available, false);
  assert.ok(noMatch.buy_style.note.includes("没有匹配到该席位的上榜记录"));
  assert.equal(noMatch.buy_style.sample, 0);
  assert.equal(noMatch.sell_style.next_day_sell.rate, null);
});

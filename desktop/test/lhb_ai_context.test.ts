// 龙虎榜 AI 页面上下文 / 预填提示词纯函数测试(不需要渲染)。
import assert from "node:assert/strict";
import test from "node:test";
import {
  DAILY_AI_SUGGESTIONS, DRAFT_PROMPTS, LHB_AI_CONTEXT_MAX, SEATS_AI_SUGGESTIONS, SEAT_AI_SUGGESTIONS, WATCH_AI_SUGGESTIONS,
  dailyAiContext, dailyDraftPrompt, relationsDraftPrompt, seatAiContext, seatDraftPrompt, seatsAiContext, watchAiContext, watchDraftPrompt,
} from "../src/verticals/finance/lhb/aiContext.ts";
import {
  applyDailyFilters, dailyFilterNote, DEFAULT_DAILY_FILTERS,
} from "../src/verticals/finance/lhb/format.ts";
import { LHB_STYLE_FIXTURE } from "./helpers/lhbStyleFixture.ts";

const seatA = { id: "s1", name: "华泰证券股份有限公司深圳益田路荣超商务中心证券营业部", short_name: "益田路", kind: "营业部" };
const seatB = { id: "s2", name: "中国银河证券股份有限公司绍兴证券营业部", short_name: "绍兴", kind: "营业部" };
const seatC = { id: "s3", name: "东方财富证券股份有限公司拉萨团结路第二证券营业部", short_name: "拉萨团结路", kind: "营业部" };

const REASON = {
  reason_raw: "日涨幅偏离值达到7%的前5只证券",
  reason_norm: "涨幅偏离",
  lhb_buy_amount: 250000000, lhb_sell_amount: 80000000, lhb_net_amount: 170000000,
  net_ratio: 10.0962, deal_ratio: 12.5,
  d1_chg: 3.21, d2_chg: -1.2, d5_chg: -2.5, d10_chg: 4.8,
  buy_seat_count: 5, sell_seat_count: 4, explain: "收盘涨幅 10.10%",
};
const STOCK_OK = {
  code: "002369", name: "卓翼科技", market: "SZ", board_type: "主板",
  close: 12.34, pct_chg: 10.0962, turnover_rate: 15.2, amount: 1234567890, float_market_cap: 5600000000,
  lhb_buy_amount: 250000000, lhb_sell_amount: 80000000, lhb_net_amount: 170000000, lhb_total_amount: 330000000,
  net_ratio: 10.0962, deal_ratio: 12.5, d1_chg: 3.21, d2_chg: -1.2, d5_chg: -2.5, d10_chg: 4.8,
  buy_seat_count: 5, sell_seat_count: 4, primary_reason: REASON.reason_raw, reasons: [REASON, { ...REASON, reason_raw: "连续三个交易日累计偏离20%" }],
  institution: { inst_buy_count: 2, inst_sell_count: 1, inst_buy_amount: 90000000, inst_sell_amount: 30000000, inst_net_amount: 60000000 },
};
const STOCK_NULL = {
  code: "000001", name: "平安银行", market: "SZ", board_type: null,
  close: null, pct_chg: null, turnover_rate: null, amount: null, float_market_cap: null,
  lhb_buy_amount: null, lhb_sell_amount: null, lhb_net_amount: null, lhb_total_amount: null,
  net_ratio: null, deal_ratio: null, d1_chg: null, d2_chg: null, d5_chg: null, d10_chg: null,
  buy_seat_count: null, sell_seat_count: null, primary_reason: null, reasons: [], institution: null,
};

const DAILY = {
  date: "2026-12-30", first_date: "2026-10-01", latest_date: "2026-12-31", prev_date: "2026-12-29", next_date: null,
  covered: true, trading_day: true,
  counts: { stocks: 2, events: 3, net_buy_stocks: 1, net_sell_stocks: 1, total_buy: 550000000, total_sell: 270000000 },
  stocks: [STOCK_OK, STOCK_NULL],
  notes: ["金额单位为元，页面按亿 / 万换算。"],
  money_unit: "yuan", generated_at: "2026-12-30T19:30:00+08:00",
};

const SEATS = {
  total: 12, page: 1, page_size: 20, page_count: 2, q: "彩田路", sort: "net_amount", order: "desc",
  seats: [{
    ...seatA, first_date: "2026-10-08", last_date: "2026-12-30", trade_days: 12, event_count: 18,
    buy_count: 15, sell_count: 5, buy_amount: 1234567890, sell_amount: 456789000, net_amount: 777778890,
  }],
  notes: ["席位按营业部 / 机构专用归类。"],
  money_unit: "yuan", generated_at: "2026-12-30T19:30:00+08:00",
};

const DETAIL = {
  seat: seatA,
  summary: {
    first_date: "2026-10-08", last_date: "2026-12-30", trade_days: 12, event_count: 18,
    buy_count: 15, sell_count: 5, buy_amount: 1234567890, sell_amount: 456789000, net_amount: 777778890, active_months: 3,
    stock_count: 128,
  },
  style: {
    board_types: [{ label: "主板", count: 12, share: 0.6 }, { label: "创业板", count: 6, share: 0.3 }],
    avg_pct_chg: 2.34, avg_turnover: 8.2, avg_float_market_cap: 5600000000, avg_buy_amount: 120000000, avg_net_amount: 34000000,
    labels: [{ key: "focus", label: "风格标签", value: "追涨强势股" }],
    ...LHB_STYLE_FIXTURE,
  },
  premium: {
    d1: { avg: 1.2, median: 0.5, win_rate: 0.555, sample: 20, missing: 2 },
    d2: { avg: 2.4, median: 1.1, win_rate: 0.6, sample: 18, missing: 4 },
    d5: { avg: null, median: null, win_rate: null, sample: 0, missing: 22 },
    d10: { avg: -3.2, median: -2.5, win_rate: 0.352, sample: 15, missing: 7 },
    note: "样本少于 5 次时不给均值。",
  },
  monthly: [{ month: "2026-12", buy_amount: 834567890, sell_amount: 256789000, net_amount: 577778890, trade_days: 6, events: 10 }],
  top_stocks: [
    {
      code: "002369", name: "卓翼科技", buy_count: 3, sell_count: 1, total_buy: 360000000, total_sell: 80000000,
      net_amount: 280000000, first_date: "2026-10-08", last_date: "2026-12-30", repeat_buy: true,
    },
    {
      code: "000001", name: "平安银行", buy_count: 1, sell_count: 0, total_buy: 50000000, total_sell: 0,
      net_amount: 50000000, first_date: "2026-12-01", last_date: "2026-12-01", repeat_buy: false,
    },
  ],
  notes: ["席位按公开营业部名称归类；金额单位元。"],
  money_unit: "yuan", generated_at: "2026-12-30T19:30:00+08:00",
};

const TRADE_1 = {
  date: "2026-12-30", code: "002369", name: "卓翼科技", board_type: "主板",
  buy_amount: 120000000, sell_amount: 0, net_amount: 120000000, side: "buy",
  reasons: ["日涨幅偏离值达到7%的前5只证券", "连续三个交易日内收盘价格涨幅偏离值累计达到20%"],
  primary_reason: "日涨幅偏离值达到7%的前5只证券",
  pct_chg: 10.0962, d1_chg: 3.21, d2_chg: null, d5_chg: -2.5, d10_chg: null,
};
const TRADE_2 = {
  date: "2026-12-29", code: "000001", name: "平安银行", board_type: null,
  buy_amount: 50000000, sell_amount: 50000000, net_amount: 0, side: "both",
  reasons: ["日振幅值达到15%的前5只证券"], primary_reason: null,
  pct_chg: null, d1_chg: null, d2_chg: null, d5_chg: null, d10_chg: null,
};
const TRADES = {
  seat: seatA, total: 25, page: 1, page_size: 20, page_count: 2, from: null, to: null, side: "all",
  trades: [TRADE_1, TRADE_2],
  money_unit: "yuan", generated_at: "2026-12-30T19:30:00+08:00",
};

const RELATIONS = {
  seat: seatA, window: 20,
  same_day: [{
    seat: seatB, count: 4, common_stocks: 3, last_date: "2026-12-30", avg_lag_days: 0, max_lag_days: 0,
    examples: [{ date: "2026-12-30", code: "002369", name: "卓翼科技", other_date: "2026-12-30", lag_days: 0 }],
  }],
  follows: [{
    seat: seatC, count: 2, common_stocks: 2, last_date: "2026-12-29", avg_lag_days: 1.5, max_lag_days: 3,
    examples: [{ date: "2026-12-29", code: "002369", name: "卓翼科技", other_date: "2026-12-30", lag_days: 1 }],
  }],
  leads: [],
  notes: ["联动按同日 / 相邻交易日公开上榜记录统计。"],
  generated_at: "2026-12-30T19:30:00+08:00",
};

const PAIR = {
  a: seatA, b: seatB, window: 20,
  same_day: { count: 4, common_stocks: 3, last_date: "2026-12-30", avg_lag_days: 0, max_lag_days: 0, examples: [] },
  a_to_b: { count: 2, common_stocks: 2, last_date: "2026-12-29", avg_lag_days: 1.8, max_lag_days: 3, examples: [] },
  b_to_a: { count: 1, common_stocks: 1, last_date: "2026-12-28", avg_lag_days: 2.5, max_lag_days: 5, examples: [] },
  common_stocks: [{ code: "002369", name: "卓翼科技", a_buy_count: 3, b_buy_count: 2, last_date: "2026-12-30" }],
  shared_activity: [
    {
      date: "2026-12-30", code: "002369", name: "卓翼科技", seat: "a", side: "buy",
      buy_amount: 120000000, sell_amount: 0, net_amount: 120000000, primary_reason: "日涨幅偏离值达到7%的前5只证券",
    },
    {
      date: "2026-12-29", code: "002369", name: "卓翼科技", seat: "b", side: "sell",
      buy_amount: 0, sell_amount: 50000000, net_amount: -50000000, primary_reason: null,
    },
    {
      date: "2026-12-28", code: "002369", name: "卓翼科技", seat: "b", side: "both",
      buy_amount: 30000000, sell_amount: 20000000, net_amount: 10000000, primary_reason: "日振幅值达到15%的前5只证券",
    },
  ],
  timeline: [
    { date: "2026-12-30", code: "002369", name: "卓翼科技", type: "same_day", lag_days: 0 },
    { date: "2026-12-30", code: "002369", name: "卓翼科技", type: "a_to_b", b_date: "2026-12-29", lag_days: 1 },
  ],
  notes: ["只呈现历史共现，不代表协同。"],
  generated_at: "2026-12-30T19:30:00+08:00",
};

const WATCH = {
  date: "2026-12-30", today: "2026-12-31", is_today: false, fallback_to_latest: true,
  latest_date: "2026-12-30", first_date: "2026-10-01",
  watched: [{
    id: "w1", seat_id: "s1", seat_name: seatA.name, short_name: seatA.short_name,
    note: "老牌游资，重点观察", last_seen: "2026-12-30", trade_days: 12,
  }],
  matches: [{ seat_id: "s1", seat_name: seatA.name, short_name: seatA.short_name, trades: [TRADE_1] }],
  total_matches: 1,
  notes: ["每天 19:10 自动检查一次，程序没运行时会补跑。"],
  generated_at: "2026-12-31T09:00:00+08:00",
};

const FOOTER_CHECK = (s: string) => {
  assert.match(s, /口径说明/);
  assert.match(s, /仅基于页面公开数据、不构成投资建议/);
  assert.ok(s.length <= LHB_AI_CONTEXT_MAX, `上下文长度 ${s.length} 超过 ${LHB_AI_CONTEXT_MAX}`);
};

test("dailyAiContext:日期/统计/前 30 只股票/金额/原因/机构/notes,缺失写「—」", () => {
  const s = dailyAiContext(DAILY);
  FOOTER_CHECK(s);
  for (const x of [
    "交易日 2026-12-30", "上榜股票 2 只", "上榜事件 3 条", "主事件合计买入 5.50 亿", "合计卖出 2.70 亿",
    "卓翼科技 002369", "涨跌幅 +10.10%", "龙虎榜净额 +1.70 亿", "买入 2.50 亿", "卖出 8,000.00 万",
    "机构净额 +6,000.00 万", "日涨幅偏离值达到7%的前5只证券", "共 2 条原因", "次日 +3.21% / 5日 -2.50%",
    "平安银行 000001", "金额单位为元，页面按亿 / 万换算。",
    "本地历史库公开龙虎榜数据", "金额单位原始为元", "仅可核对事实",
  ]) assert.ok(s.includes(x), `daily 上下文应包含「${x}」`);
  const nullLine = s.split("\n").find((line) => line.includes("平安银行 000001")) ?? "";
  assert.match(nullLine, /涨跌幅 —/);
  assert.match(nullLine, /龙虎榜净额 —/);
  assert.match(nullLine, /机构净额 —/);
  assert.doesNotMatch(nullLine, /\+0\.00%|0\.00 亿/);

  // 超过 30 只:只列前 30 只并注明截断
  const many = Array.from({ length: 35 }, (_, i) => ({
    ...STOCK_OK, code: String(600000 + i), name: `样例股${i + 1}`,
  }));
  const long = dailyAiContext({ ...DAILY, stocks: many, counts: { ...DAILY.counts, stocks: 35 } });
  FOOTER_CHECK(long);
  assert.ok(long.includes("样例股1 600000"));
  assert.ok(long.includes("样例股30 600029"));
  assert.ok(!long.includes("样例股31 600030"));
  assert.ok(long.includes("共 35 只，已截断只列前 30 只"));
});

test("dailyAiContext:可选筛选状态说明附在上下文里;传入筛选后数据时统计与列表为筛选口径", () => {
  const stStock = { ...STOCK_OK, code: "600002", name: "ST样例", is_st: true, is_gem_or_star: false };
  const raw = {
    ...DAILY,
    counts: { ...DAILY.counts, stocks: 2, events: 4 },
    stocks: [STOCK_OK, stStock],
  };
  const filtered = applyDailyFilters(raw, DEFAULT_DAILY_FILTERS);
  const note = dailyFilterNote(DEFAULT_DAILY_FILTERS);
  assert.equal(note, "当前筛选：ST 股=隐藏；创业板/科创板=显示");
  const s = dailyAiContext(filtered, note);
  FOOTER_CHECK(s);
  assert.ok(s.includes("当前筛选：ST 股=隐藏；创业板/科创板=显示"));
  assert.ok(s.includes("上榜股票 1 只"));
  assert.ok(s.includes("上榜事件 2 条"));
  assert.ok(s.includes("卓翼科技 002369"));
  assert.ok(!s.includes("ST样例 600002"));

  // 没带「当前筛选」前缀的说明会补上前缀;空说明不添加
  const bare = dailyAiContext(DAILY, "ST 股=显示；创业板/科创板=隐藏");
  FOOTER_CHECK(bare);
  assert.ok(bare.includes("当前筛选：ST 股=显示；创业板/科创板=隐藏"));
  assert.ok(bare.includes("上榜股票 2 只"));
  const none = dailyAiContext(DAILY, "   ");
  assert.ok(!none.includes("当前筛选"));
});

test("seatsAiContext:搜索词/排序/总数/当前页席位摘要与口径", () => {
  const s = seatsAiContext(SEATS);
  FOOTER_CHECK(s);
  for (const x of [
    "搜索词「彩田路」", "排序 net_amount 降序", "第 1 / 2 页", "每页 20 条", "共 12 个席位",
    "益田路", seatA.name, "营业部", "上榜天数 12", "买 15 次 / 卖 5 次", "买入额 12.35 亿", "净额 +7.78 亿",
    "首次 2026-10-08 / 最近 2026-12-30", "席位按营业部 / 机构专用归类。",
  ]) assert.ok(s.includes(x), `seats 上下文应包含「${x}」`);
});

test("seatAiContext:席位/风格/溢价/偏爱股/交易明细/联动滞后/双席位对比;缺失不写成 0", () => {
  const s = seatAiContext(DETAIL, TRADES, RELATIONS, PAIR, 20);
  FOOTER_CHECK(s);
  for (const x of [
    "龙虎榜席位详情", seatA.name, "短名：益田路", "类型：营业部", "首次上榜 2026-10-08", "最近上榜 2026-12-30",
    "涉及股票数 128（含买卖）", "累计买入 12.35 亿", "累计净额 +7.78 亿",
    "席位风格·基础画像", "主板 12 次（占比 60.0%）", "创业板 6 次（占比 30.0%）", "平均上榜涨跌幅 +2.34%", "平均换手率 8.20%",
    "平均流通市值 56.00 亿", "风格标签=追涨强势股",
    "席位风格·买入手法（单日榜买入榜净买入样本 20 次，中等可信（20–49 次），另有 2 条无日线未计入）：首板 8 次（40.0%）、反包/弱转强 0 次（0.0%）、一进二 5 次（25.0%）、二进三 0 次（0.0%）、高标接力 2 次（10.0%）、炸板/触板未封 2 次（10.0%）、半路/追涨 1 次（5.0%）、低吸/其他 2 次（10.0%）、深水低吸/反核 0 次（0.0%）",
    "主导手法 首板（40.0%）", "涨停日买入占比 65.0%", "涨停买入平均连板 1.6", "参与当日最高板占比 5.0%",
    "标签：涨停日买入为主、首板为主",
    "席位风格·涨停板型（涨停日买入样本 13 次）：一字板 3 次（23.1%）、T字板 4 次（30.8%）、换手板 6 次（46.2%）；同日双向榜 3 次（15.0%）；地天板 1 次（5.0%）；20cm 占比 25.0%；次新股占比 10.0%；ST 占比 2.0%。",
    "席位风格·卖出节奏（单日榜卖出榜净卖出样本 15 次；买入样本 20 次）：可见次日卖出 6 次（30.0%）",
    "可观察持有间隔：次日卖出 6 次（30.0%）、2–5 个交易日 5 次（25.0%）、6–20 个交易日 3 次（15.0%）、20 日内未再上榜卖出 6 次（30.0%）",
    "观察样本 14 次，平均 3.20 交易日 / 中位 2 交易日",
    "卖出日状态：涨停日卖出 4 次（26.7%）、上涨日卖出（未涨停） 3 次（20.0%）、下跌日卖出（-5%~0） 2 次（13.3%）、大跌/跌停日卖出（≤-5%） 4 次（26.7%）、平盘卖出 2 次（13.3%）",
    "标签：次日兑现倾向较高、短线快进快出",
    "席位风格·分阶段（样本区间 24 个月，按半年自适应分段；最新 4 个样本≥5 的阶段；首位手法 / 次日卖出率）：2025 上半年（n=10）首位 高标接力 60.0% / 次日卖出 20.0%",
    "2026 上半年（n=10）首位 一进二 60.0% / 次日卖出 30.0%",
    "2026 下半年（n=10）首位 首板 80.0% / 次日卖出 30.0%",
    "席位风格变化（已确认变化）：更早历史（2024H2–2025H2）以「高标接力」为主（63.6%），近期（2026H1–2026H2）转为「首板」为主（60.0%）",
    "席位风格口径：只统计单日榜；买入手法按日线计算；另有 2 条无日线未计入。",
    "卖出节奏口径：只统计单日榜；持有节奏只统计买入后同一股票再次上榜卖出；未上榜卖出不可见。",
    "赚钱效应与溢价", "D1 均值 +1.20% / 中位 +0.50% / 胜率 55.5% / 样本 20 / 缺失 2",
    "D5 均值 — / 中位 — / 胜率 — / 样本 0 / 缺失 22", "D10 均值 -3.20%",
    "偏爱股池", "反复买入 1 只", "卓翼科技 002369", "[反复买入]", "买入 3 次 / 卖出 1 次", "累计买入 3.60 亿",
    "当前交易明细页（第 1 / 2 页", "共 25 条", "2026-12-30 卓翼科技 002369（主板） 买入", "原因：日涨幅偏离值达到7%的前5只证券（共 2 条原因）",
    "次日 d1 +3.21% / 5日 d5 -2.50%", "平安银行 000001 双向", "当日 — / 次日 d1 — / 5日 d5 —",
    "联动席位（时间窗 20 个交易日", "同天共同买入 / 之后 20 个交易日内跟随买入 / 之前 20 个交易日内领先买入",
    "同天共同买入：绍兴", "平均滞后 0 交易日 / 最大滞后 0 交易日",
    "跟随买入：拉萨团结路", "平均滞后 1.5 交易日 / 最大滞后 3 交易日", "（对方 2026-12-30，滞后 1 交易日）",
    "领先买入：无",
    "双席位对比（时间窗 20 个交易日）", "A→B 跟随买入", "平均滞后 1.8 交易日 / 最大滞后 3 交易日",
    "B→A 跟随买入", "平均滞后 2.5 交易日 / 最大滞后 5 交易日",
    "共同买入过的股票：卓翼科技 002369",
    "共同股票池内两席位活动（含卖出，共 3 条）",
    "2026-12-30 益田路(A) 卓翼科技 002369 方向 买入；买入额 1.20 亿 / 卖出额 0 元 / 净额 +1.20 亿；原因：日涨幅偏离值达到7%的前5只证券",
    "2026-12-29 绍兴(B) 卓翼科技 002369 方向 卖出；买入额 0 元 / 卖出额 5,000.00 万 / 净额 -5,000.00 万；原因：—",
    "2026-12-28 绍兴(B) 卓翼科技 002369 方向 双向；买入额 3,000.00 万 / 卖出额 2,000.00 万 / 净额 +1,000.00 万；原因：日振幅值达到15%的前5只证券",
    "最近联动时间线", "A→B 跟随买入 滞后 1 交易日",
    "席位按公开营业部名称归类；金额单位元。", "只呈现历史共现，不代表协同。",
  ]) assert.ok(s.includes(x), `seat 上下文应包含「${x}」`);
  // 缺失的 d5 不能写成 0
  const d5Start = s.indexOf("D5 均值");
  const d5End = s.indexOf("D10 均值");
  assert.doesNotMatch(s.slice(d5Start, d5End), /0\.00%|均值 0|胜率 0/);

  // 未加载联动/对比/交易时的口径提示
  const bare = seatAiContext(DETAIL, null, null, null, 20);
  FOOTER_CHECK(bare);
  assert.match(bare, /当前交易明细：尚未加载或不在交易明细页签。/);
  assert.match(bare, /联动席位（时间窗 20 个交易日）：当前未加载或不在联动页签。/);
  assert.match(bare, /双席位对比：尚未选择对比席位或对比结果未加载。/);
});

test("seatAiContext:旧数据缺 window/滞后字段仍能写;长交易明细截断后仍保留关键字段与口径", () => {
  const oldRelations = {
    seat: seatA,
    same_day: [{
      seat: seatB, count: 1, common_stocks: 1, last_date: "2026-12-30",
      examples: [{ date: "2026-12-30", code: "002369", name: "卓翼科技", other_date: "2026-12-30" }],
    }],
    follows: [], leads: [], notes: [], generated_at: "2026-12-30T19:30:00+08:00",
  };
  const oldPair = {
    a: seatA, b: seatB,
    same_day: { count: 1, common_stocks: 1, last_date: "2026-12-30", examples: [] },
    a_to_b: { count: 0, common_stocks: 0, last_date: null, examples: [] },
    b_to_a: { count: 0, common_stocks: 0, last_date: null, examples: [] },
    common_stocks: [],
    timeline: [{ date: "2026-12-30", code: "002369", name: "卓翼科技", type: "a_to_b" }],
    notes: [], generated_at: "2026-12-30T19:30:00+08:00",
  };
  const legacyDetail = { ...DETAIL, summary: { ...DETAIL.summary, stock_count: undefined } };
  const legacy = seatAiContext(legacyDetail, TRADES, oldRelations, oldPair, 20);
  FOOTER_CHECK(legacy);
  assert.match(legacy, /涉及股票数 —（含买卖）/);
  assert.match(legacy, /平均滞后 — 交易日 \/ 最大滞后 — 交易日/);
  assert.match(legacy, /共同股票池内两席位活动（含卖出）：无（没有共同股票活动或席位为汇总通道）。/);
  assert.match(legacy, /时间窗 20 个交易日/);
  assert.match(legacy, /滞后 —/);
  assert.doesNotMatch(legacy, /NaN|undefined/);

  const shared50 = {
    ...PAIR,
    shared_activity: Array.from({ length: 50 }, (_, i) => ({
      date: "2026-12-30", code: "002369", name: `活动${String(i + 1).padStart(2, "0")}`,
      seat: i % 2 === 0 ? "a" : "b", side: "buy",
      buy_amount: 10000000, sell_amount: 0, net_amount: 10000000, primary_reason: "上榜原因样本",
    })),
  };
  const capped = seatAiContext(DETAIL, TRADES, RELATIONS, shared50, 20);
  FOOTER_CHECK(capped);
  assert.match(capped, /共同股票池内两席位活动（含卖出，共 50 条；仅列前 40 条，其余 10 条略）/);
  assert.ok(capped.includes("活动01"));
  assert.ok(capped.includes("活动40"));
  assert.ok(!capped.includes("活动41"));
  assert.ok(!capped.includes("活动50"));

  const longTrade = {
    ...TRADE_1,
    reasons: ["很长的上榜原因".repeat(20)],
    primary_reason: "很长的上榜原因".repeat(20),
  };
  const many = {
    ...TRADES,
    total: 180, page: 1, page_count: 9,
    trades: Array.from({ length: 120 }, (_, i) => ({ ...longTrade, date: `2026-12-${String((i % 28) + 1).padStart(2, "0")}`, code: String(600000 + i), name: `长样本${i + 1}` })),
  };
  const long = seatAiContext(DETAIL, many, RELATIONS, PAIR, 20);
  FOOTER_CHECK(long);
  assert.ok(long.length <= LHB_AI_CONTEXT_MAX);
  assert.match(long, /交易明细已截断：仅列前 \d+ 条，当前页共 120 条/);
  for (const x of [
    "龙虎榜席位详情", seatA.name, "赚钱效应与溢价", "偏爱股池", "联动席位（时间窗 20 个交易日",
    "平均滞后 1.5 交易日 / 最大滞后 3 交易日", "双席位对比（时间窗 20 个交易日）", "平均滞后 1.8 交易日",
    "只呈现历史共现，不代表协同。", "口径说明",
  ]) assert.ok(long.includes(x), `截断后仍应包含「${x}」`);
});

test("watchAiContext:日期/回退/关注席位/命中交易与空态原因", () => {
  const s = watchAiContext(WATCH);
  FOOTER_CHECK(s);
  for (const x of [
    "查看日期 2026-12-30", "今天 2026-12-31", "是否今天：否", "回退到最近有数据日：是（2026-12-30）",
    "关注席位（1 个）", "益田路", seatA.name, "最近上榜 2026-12-30", "上榜天数 12", "备注：老牌游资，重点观察",
    "当日命中：命中席位 1 个", "卓翼科技 002369（主板） 买入", "原因：日涨幅偏离值达到7%的前5只证券",
    "次日 d1 +3.21% / 5日 d5 -2.50%", "每天 19:10 自动检查一次，程序没运行时会补跑。",
  ]) assert.ok(s.includes(x), `watch 上下文应包含「${x}」`);

  const noWatched = watchAiContext({ ...WATCH, watched: [], matches: [], total_matches: 0 });
  FOOTER_CHECK(noWatched);
  assert.match(noWatched, /尚未关注任何席位/);
  assert.match(noWatched, /还没有关注任何席位，所以没有命中记录。/);

  const noMatch = watchAiContext({ ...WATCH, matches: [], total_matches: 0 });
  assert.match(noMatch, /该日关注的席位没有上榜记录。/);
});

test("预填提示词:带日期/席位/窗口与复盘约束,不含荐股口吻;建议问题中性", () => {
  const prompts = [
    dailyDraftPrompt("2026-12-30"),
    seatDraftPrompt("益田路"),
    relationsDraftPrompt("益田路", 60),
    watchDraftPrompt("2026-12-30"),
  ];
  for (const p of prompts) {
    for (const x of ["只依据本页数据", "区分事实与推断", "列出数据缺口", "从复盘角度分析", "不给出买卖建议", "不构成投资建议"]) {
      assert.ok(p.includes(x), `提示词应包含约束「${x}」：${p}`);
    }
    assert.doesNotMatch(p, /建议买入|推荐买入|建议卖出|择时买入|能不能买|可以买吗/);
  }
  assert.match(prompts[0]!, /2026-12-30/);
  assert.match(prompts[1]!, /益田路/);
  assert.match(prompts[1]!, /共同活动时间线（含卖出）/);
  assert.match(prompts[2]!, /益田路/);
  assert.match(prompts[2]!, /60 个交易日/);
  assert.match(prompts[2]!, /共同活动时间线（含卖出）/);
  assert.match(prompts[3]!, /2026-12-30/);
  assert.equal(typeof DRAFT_PROMPTS.daily, "function");
  assert.equal(DRAFT_PROMPTS.relations("益田路", 10).includes("10 个交易日"), true);
  assert.ok(dailyDraftPrompt("2026-12-30").includes("不构成投资建议"));
  const defaults = [dailyDraftPrompt(), watchDraftPrompt()];
  for (const p of defaults) assert.match(p, /本页|当前/);

  for (const list of [DAILY_AI_SUGGESTIONS, SEATS_AI_SUGGESTIONS, SEAT_AI_SUGGESTIONS, WATCH_AI_SUGGESTIONS]) {
    assert.ok(list.length >= 2 && list.length <= 3, "建议问题 2-3 个");
    for (const q of list) {
      assert.doesNotMatch(q, /能不能买|可以买吗|建议买入|目标价|推荐买入/);
    }
  }
});
